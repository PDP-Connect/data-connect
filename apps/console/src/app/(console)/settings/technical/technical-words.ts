// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { adminName } from "pdpp-reference-implementation/forgot-password-words";

/** Where the password is changed depends on where DataConnect runs. */
export function technicalPasswordNote(desktop: boolean): string {
  return desktop
    ? "Your password is set in DataConnect, under Settings, My sign-in."
    : `The password is set by ${adminName(null, false)}.`;
}

/** What the host can do, by the id the server reports. An id with no entry prints as its code. */
const CAPABILITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "installer.execute": "Can run installers",
  "privilege.elevate": "Can ask for administrator rights",
  "runtime.attached": "Connected to a running host",
  "runtime.durable": "Saved route records remain after a restart",
  "secrets.backend": "Has a safe place to keep secrets",
});

export function technicalCapabilityLabel(id: string): string | null {
  return Object.hasOwn(CAPABILITY_LABELS, id) ? CAPABILITY_LABELS[id]! : null;
}

/** The password line: one wording on every page. */
export function technicalPasswordState(isSet: boolean): string {
  return isSet ? "Password set" : "No password yet";
}
