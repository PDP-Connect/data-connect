// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Where the password is changed depends on where DataConnect runs. */
export function technicalPasswordNote(desktop: boolean): string {
  return desktop
    ? "Your password is set in DataConnect, under Settings, Password and sign-in."
    : "The password is set by whoever runs this server.";
}
