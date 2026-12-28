// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The location label rendered in the overlay corner. Built from `url_changed`
 * events. Hostname is the safety signal ("am I on the right site?"); the
 * pathname adds context when present. Title rides along as a hover tooltip.
 */
export interface LocationInfo {
  hostname: string;
  pathname: string;
  title: string | null;
}

/**
 * Parse a URL into a hostname + pathname display tuple. The protocol is
 * intentionally omitted — operators care about *where* not *how*. SSE may
 * forward strings that aren't a valid URL (e.g. `about:blank`); when parsing
 * fails we return null and the label hides itself.
 */
export function parseLocation(url: string, title?: string): LocationInfo | null {
  if (typeof url !== "string" || url.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // Skip non-http(s) schemes — chrome://, about:, devtools://, etc. don't help
  // an operator and would clutter the chrome.
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return {
    hostname: parsed.hostname,
    pathname: parsed.pathname === "/" ? "" : parsed.pathname,
    title: typeof title === "string" && title.length > 0 ? title : null,
  };
}
