// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { OwnerPasswordSource } from "./owner-password-data.ts"

/**
 * Whether this page has anything to press for the password. A password set where DataConnect was
 * installed, or one the desktop app keeps when this page is open on another device, has nothing
 * here: the page says where to change it, as a sentence, not as a "Password" group.
 */
export function passwordHasControl({
  inDesktopApp,
  severalPeople,
  source,
}: {
  inDesktopApp: boolean
  severalPeople: boolean
  source: OwnerPasswordSource
}): boolean {
  if (source === "env") return false
  return !(source === "desktop" && !inDesktopApp && !severalPeople)
}
