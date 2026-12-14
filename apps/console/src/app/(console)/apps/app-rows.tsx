// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { compareNames, countWords, joinList } from "@pdpp/display/plain-words";
import type { PersonZone } from "@pdpp/display/date-words";
import type { PersonClock } from "../history/day-cut.ts";
import type { ListRowData } from "../components/row.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { newestFirst } from "../lib/newest-read.ts";
import { type AppAccess, formatAppLastRead } from "./app-access.ts";
import { appNameSharedLine } from "@pdpp/display";
import { afterDot, appAccessNextEnd, appIdentityLine, appLookedPhrase, RETURNS_TO_THIS_COMPUTER } from "./app-access-words.ts";
import type { AppPresentationRow } from "./app-presentation.ts";
import { appSourceCount } from "./unused-apps.ts";

/** Apps that read most recently first; ties and never-read apps by name, with numbers in order (4 before 39). */
export function sortAppsByRecentReading<T extends Pick<AppAccess, "lastRead" | "name">>(apps: readonly T[]): T[] {
  return [...apps].sort(
    (a, b) => newestFirst(a.lastRead, b.lastRead) || compareNames(a.name, b.name)
  );
}

/** What an app can read, in one phrase: the data sources' names when there are one or two, else how many. */
export function appReadsPhrase(app: AppAccess): string {
  return readsPhrase(app, "en-US");
}

function readsPhrase(app: AppAccess, language: string): string {
  const names = [...new Set(app.sources)];
  if (names.length > 0 && names.length <= 2 && !app.readsAllSources) {
    return joinList(names, language);
  }
  const count = appSourceCount(app);
  return count ? countWords(count, { one: "data source", other: "data sources" }, language) : "No data sources";
}

/**
 * When an app last read, in the words a row shows: a time, or, for an app that only asked what it can read, when it did
 * that and that no records were read, or "Never read" for an app that made no call at all.
 */
export function appLastReadPhrase(app: Pick<AppAccess, "lastRead" | "lastLooked">, now: number, person: { language: string; zone: PersonZone }, startsLine = true): string {
  if (app.lastRead) return afterDot(`Read ${formatAppLastRead(app.lastRead, now, person)}`, startsLine);
  return app.lastLooked ? appLookedPhrase(formatAppLastRead(app.lastLooked, now, person), startsLine) : afterDot("Never read", startsLine);
}

/** Add the name-conflict warning to an app row. */
export function appSecondLine(
  app: Pick<AppAccess, "name" | "sharesName" | "state">,
  detail: string
): ReactNode {
  if (app.state !== "reading") return detail;
  if (!app.sharesName) return detail || null;
  return <span>{detail} <StateMark tone="attention">{appNameSharedLine(app.name)}</StateMark></span>;
}

/** Every row of the list says when the app last read (or that it never did) and what it can read, and ends in a chevron. */
export function appRowData(
  app: AppAccess,
  options: { clock?: PersonClock | null; demo?: string | undefined; language?: string; now: number; stopped?: boolean; presentation?: AppPresentationRow | undefined; zone: PersonZone }
): ListRowData {
  const { clock, demo, language = "en-US", now, stopped = false, presentation, zone } = options;
  const person = { language, zone };
  const href = `/apps/${encodeURIComponent(app.hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`;
  if (!app.verifiedHost && app.place === "this computer" && app.state === "reading" && !stopped) {
    const detail = [appIdentityLine(app), RETURNS_TO_THIS_COMPUTER].filter(Boolean).join(" · ");
    return { id: app.hrefId, title: app.name, second: appSecondLine(app, detail), href, label: "app" };
  }
  const grouped = presentation && presentation.earlier.length > 0 ? presentation : null;
  const sources = grouped?.sources;
  const identity = appIdentityLine(app);
  const detail = [
    identity,
    appLastReadPhrase(grouped ?? app, now, person, !identity),
    sources ? (sources.length > 2 ? countWords(sources.length, { one: "data source", other: "data sources" }, language) : joinList(sources, language) || "No data sources") : readsPhrase(app, language),
    grouped ? "" : appAccessNextEnd(app, clock, now, language),
  ].filter(Boolean).join(" · ");
  const second = stopped
    ? `${app.stoppedReason === "expired" ? "Ended" : "Removed"}${app.stoppedAt ? ` ${formatAppLastRead(app.stoppedAt, now, person)}` : ""}`
    : appSecondLine(app, detail);
  return { id: app.hrefId, title: app.name, second, href, label: "app" };
}
