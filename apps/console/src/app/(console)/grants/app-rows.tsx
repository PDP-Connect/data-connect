// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { PersonClock } from "../history/day-cut.ts";
import type { ListRowData } from "../components/row.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { type AppAccess, formatAppLastRead } from "./app-access.ts";
import { appAccessEndingSoon } from "./app-access-words.ts";
import { appSourceCount } from "./unused-apps.ts";

/** Apps that read most recently first; ties and never-read apps by name, with numbers in order (4 before 39). */
export function sortAppsByRecentReading<T extends Pick<AppAccess, "lastRead" | "name">>(apps: readonly T[]): T[] {
  return [...apps].sort(
    (a, b) => (b.lastRead ?? "").localeCompare(a.lastRead ?? "") || a.name.localeCompare(b.name, "en", { numeric: true })
  );
}

/** What an app can read, in one phrase: the data sources' names when there are one or two, else how many. */
export function appReadsPhrase(app: AppAccess): string {
  const names = [...new Set(app.sources)];
  if (names.length > 0 && names.length <= 2 && !app.readsAllSources) {
    return names.join(" and ");
  }
  const count = appSourceCount(app);
  return count ? `${count.toLocaleString("en-US")} data source${count === 1 ? "" : "s"}` : "No data sources";
}

/**
 * "Not verified" is the normal case for apps that run on the owner's own computer. When most apps
 * share it, it is said once above the list; a mark on a row means that row differs from the rest.
 */
export function unverifiedIsNormal(apps: readonly Pick<AppAccess, "verified">[]): boolean {
  return apps.length > 0 && apps.filter((app) => !app.verified).length * 2 > apps.length;
}

/** When an app last read, in the words a row shows: a time, or "Never read". */
export function appLastReadPhrase(app: Pick<AppAccess, "lastRead">, now: number): string {
  return app.lastRead ? `Read ${formatAppLastRead(app.lastRead, now)}` : "Never read";
}

/** Every row of the list says when the app last read (or that it never did) and what it can read, and ends in a chevron. */
export function appRowData(
  app: AppAccess,
  options: { clock?: PersonClock | null; demo?: string | undefined; now: number; stopped?: boolean; markUnverified?: boolean }
): ListRowData {
  const { clock, demo, now, stopped = false, markUnverified = false } = options;
  const detail = [appLastReadPhrase(app, now), appReadsPhrase(app), appAccessEndingSoon(app, clock, now)].filter(Boolean).join(" · ");
  const second = stopped
    ? `${app.stoppedReason === "expired" ? "Ended" : "Removed"}${app.stoppedAt ? ` ${formatAppLastRead(app.stoppedAt, now)}` : ""}`
    : markUnverified && !app.verified
      ? <span><StateMark tone="attention">Not verified</StateMark>{` · ${detail}`}</span>
      : detail;
  const href = `/grants/${encodeURIComponent(app.hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`;
  return { id: app.hrefId, title: app.name, second, href, label: "app" };
}
