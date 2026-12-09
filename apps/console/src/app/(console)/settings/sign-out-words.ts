// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The questions asked before someone signs out a device. Two screens ask them (the sessions list
 * and the signed-in devices list), so each question is written here once.
 */

/** Asked before signing out every device except this one. */
export const SIGN_OUT_OTHER_DEVICES_CONFIRM = "Sign out the other devices? They will need to sign in again.";

/** Asked before signing out every device, this one included. */
export const SIGN_OUT_ALL_DEVICES_CONFIRM = "Sign out all devices, including this one? You will need to sign in again.";

/** Asked before signing out one listed device. */
export const SIGN_OUT_THIS_DEVICE_CONFIRM = "Sign out this device? It will need to sign in again.";

export const NO_DEVICES_SIGNED_IN = "No devices are signed in.";
