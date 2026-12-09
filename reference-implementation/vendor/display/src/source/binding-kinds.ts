// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Binding evidence about this connection, not a capability a connector may offer. */
export const BROWSER_SESSION_BINDING_KINDS = ["browser_collector", "browser_enrollment_shell"] as const;
export type BrowserSessionBindingKind = (typeof BROWSER_SESSION_BINDING_KINDS)[number];

const browserKinds: ReadonlySet<string> = new Set(BROWSER_SESSION_BINDING_KINDS);
export function isBrowserSessionBindingKind(value: string | null | undefined): value is BrowserSessionBindingKind {
  return typeof value === "string" && browserKinds.has(value);
}
