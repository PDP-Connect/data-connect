// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When Explore's server says a page position no longer applies (`invalid_cursor`: the cursor expired, is unknown, or
 * was cut before Explore finished preparing its date index), the person is not stuck on an error. The loader restarts
 * Explore from the top at a URL with both cursor trails and the snapshot anchor removed, keeping every other filter
 * and the order, and the page says so in one line (`EXPLORE_RESTARTED_MESSAGE`).
 *
 * No server-only imports: the page and its tests both read this.
 */

import { refErrorCode } from "../lib/static-secret-refusal.ts";

/** The params that hold a position in the feed. A restart drops these and nothing else. */
const POSITION_PARAMS = ["cursors", "ucursors", "anchor"] as const;

/** Set on the restart URL so the restarted page can say why it is at the top. */
export const EXPLORE_RESTARTED_PARAM = "restarted";

type SearchParamValue = string | readonly string[] | undefined;

/** Whether the URL holds a feed position. Only then can a refused cursor have come from it. */
export function hasFeedPosition(params: Readonly<Record<string, SearchParamValue>>): boolean {
  return POSITION_PARAMS.some((name) => {
    const value = params[name];
    return Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.length > 0;
  });
}

/**
 * Whether a failed Explore read is the server's typed `invalid_cursor` refusal. It reads the error the console's server
 * client throws for a non-ok answer (`status` and the raw `bodyText` of the reference server's `{ error: { code } }`
 * envelope) and the in-process error that carries `code`.
 */
export function isStaleExploreCursorError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { body, bodyText, code, status } = error as { body?: unknown; bodyText?: unknown; code?: unknown; status?: unknown };
  if (code === "invalid_cursor") {
    return true;
  }
  // `body` is what the source record list's server client keeps (ResourceServerHttpError); `bodyText` is Explore's.
  const text = bodyText ?? body;
  return status === 400 && typeof text === "string" && refErrorCode(text) === "invalid_cursor";
}

/** The URL of the same Explore view from the top: every param but the feed position, plus the restart marker. */
export function exploreRestartHref(explorePath: string, params: Readonly<Record<string, SearchParamValue>>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || name === EXPLORE_RESTARTED_PARAM || (POSITION_PARAMS as readonly string[]).includes(name)) {
      continue;
    }
    for (const item of typeof value === "string" ? [value] : value) {
      query.append(name, item);
    }
  }
  query.set(EXPLORE_RESTARTED_PARAM, "1");
  return `${explorePath}?${query.toString()}`;
}
