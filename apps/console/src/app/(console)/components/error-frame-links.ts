// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const SERVER_CHECKS_PATH = "/server-checks";

/**
 * Whether a failed page offers "Server checks". The desktop app has no such page to send a person to, and a page
 * under Server checks that just failed never links to itself.
 */
export function offersServerChecks(desktop: boolean, pathname: string | null): boolean {
  if (desktop) return false;
  return !(pathname === SERVER_CHECKS_PATH || pathname?.startsWith(`${SERVER_CHECKS_PATH}/`));
}
