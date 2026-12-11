// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { groupGrantAccessByApp } from "../../../grants/app-access.ts";
import type { AppAccess } from "../../../lib/ref-client.ts";

/** Long enough for a healthy local read; the result must not wait on a slow one. */
export const APP_READ_LIMIT_MS = 1500;

/**
 * True only when the app list was read in time and no app can read records yet.
 * A slow, failed or unavailable read says nothing, so the page keeps today's actions.
 * `read` resolves to the registrations, or null when the server could not give them.
 */
export async function noAppConnected(
  read: () => Promise<readonly AppAccess[] | null>,
  limitMs: number = APP_READ_LIMIT_MS,
  now: number = Date.now(),
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, limitMs, null);
  });
  try {
    const registrations = await Promise.race([read().catch(() => null), slow]);
    return registrations !== null && !groupGrantAccessByApp([...registrations], now).some((app) => app.state === "reading");
  } finally {
    clearTimeout(timer);
  }
}
