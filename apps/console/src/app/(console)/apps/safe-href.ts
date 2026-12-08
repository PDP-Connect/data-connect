// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A link address that is safe to put in an `href`: an absolute http or https address, or null.
 * Addresses come from apps and from requests an app made, so a `javascript:` or `data:` address,
 * or one that is not an address at all, must never become a link.
 */
export function safeHref(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}
