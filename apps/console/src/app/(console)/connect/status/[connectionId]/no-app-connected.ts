// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { appSourceKeys, groupGrantAccessByApp } from "../../../apps/app-access.ts";
import type { AppAccess } from "../../../lib/ref-client.ts";

/** Long enough for a healthy local read; the result must not wait on a slow one. */
export const APP_READ_LIMIT_MS = 1500;

/** An app that can read this data source. */
export interface AppHere {
  /** The name of an app DataConnect checked. Null for any other: it only says its name, and a page cannot vouch for it. */
  readonly name: string | null;
  /** The kinds of record whose newest it may read: not one limited to named records or to a time. */
  readonly kinds: readonly string[];
}

/** No app reads anything; apps read other data sources only; or the apps that read this one. */
export type AppsHere = "none" | "elsewhere" | readonly AppHere[];

/**
 * Which apps can read records of this data source. Null when the app list was not read in time or could not be read:
 * that says nothing, so the page promises nothing on it.
 * `read` resolves to the registrations, or null when the server could not give them.
 */
export async function appsThatRead(
  read: () => Promise<readonly AppAccess[] | null>,
  connectionId: string,
  limitMs: number = APP_READ_LIMIT_MS,
  now: number = Date.now(),
): Promise<AppsHere | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, limitMs, null);
  });
  try {
    const registrations = await Promise.race([read().catch(() => null), slow]);
    if (registrations === null) return null;
    const reading = groupGrantAccessByApp([...registrations], now).filter((app) => app.state === "reading");
    if (!reading.length) return "none";
    let unnamed = false;
    const here = reading.flatMap((app): AppHere[] => {
      const rows = app.sourceAccess.filter((access) => access.in_force);
      unnamed ||= rows.some((access) => appSourceKeys(access).some((key) => !key.startsWith("connection:")));
      const mine = rows.filter((access) => appSourceKeys(access).includes(`connection:${connectionId}`));
      if (!mine.length) return [];
      const newest = mine.flatMap((access) => access.kinds.filter((kind) =>
        access.kind_limits?.[kind]?.every((limit) => limit.since || limit.until || limit.records) !== true));
      return [{ name: app.verified && app.nameGiven !== false ? app.name : null, kinds: [...new Set(newest)] }];
    });
    // Access that names no account may cover this one: that is not known here.
    return unnamed ? null : here.length ? here : "elsewhere";
  } finally {
    clearTimeout(timer);
  }
}
