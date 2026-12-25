// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Troubleshooting, and the older address its technical pages still use. */
const TROUBLESHOOTING_PATHS = ["/settings/troubleshooting", "/server-checks"];

/** Whether a failed page offers "Troubleshooting". A Troubleshooting page that just failed never links to itself. */
export function offersTroubleshooting(pathname: string | null): boolean {
  return !TROUBLESHOOTING_PATHS.some((path) => pathname === path || pathname?.startsWith(`${path}/`));
}
