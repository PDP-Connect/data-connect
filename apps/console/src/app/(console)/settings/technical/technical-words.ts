// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Display labels for the host capabilities shown in Troubleshooting. */
const CAPABILITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "host.platform": "Operating system",
  "installer.execute": "Can run installers",
  "privilege.elevate": "Can ask for administrator rights",
  "runtime.attached": "Connected to a running host",
  "runtime.durable": "Saved route records remain after a restart",
  "runtime.session": "Can keep a temporary address while DataConnect runs",
  "secrets.backend": "Has a safe place to keep secrets",
});

export function technicalCapabilityLabel(id: string): string | null {
  return Object.hasOwn(CAPABILITY_LABELS, id) ? CAPABILITY_LABELS[id]! : null;
}

/** The password line: one wording on every page. */
export function technicalPasswordState(isSet: boolean): string {
  return isSet ? "Password set" : "No password yet";
}
