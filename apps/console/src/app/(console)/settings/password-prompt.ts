// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The one text and one button wherever the app asks the owner to choose a password. The native password
// window keeps the same words in public/owner-password.html; a test holds the two together, the effect line too.

export const PASSWORD_PROMPT =
  "An app may ask for this password when you sign in. Once remote access is on, anyone with your address can reach the public sign-in page, so choose a password that is hard to guess."

// What choosing a password does to what is already signed in, said before the person confirms.
export const PASSWORD_EFFECT = "Everything signed in with the old password is signed out, including other browsers and command-line tokens. Apps you've allowed keep their access."

export const CHOOSE_PASSWORD = "Choose a password"
