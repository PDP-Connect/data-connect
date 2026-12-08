// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { countWords, joinList } from "@pdpp/display/plain-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { type PersonClock, zoneOfClock } from "../history/day-cut.ts";
import type { ListRowData } from "../components/row.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { newestFirst } from "../lib/newest-read.ts";
import { type AppAccess, appActiveConnections } from "./app-access.ts";
import { appAccessEndingSoon, appConnectionsLine, appNameSharedLine, appOriginLine, appOriginUnconfirmedLine } from "./app-access-words.ts";
import type { AppPresentationRow } from "./app-presentation.ts";
import { appSourceCount } from "./unused-apps.ts";

/** Apps that read most recently first; ties and never-read apps by name, with numbers in order (4 before 39). */
export function sortAppsByRecentReading<T extends Pick<AppAccess, "lastRead" | "name">>(apps: readonly T[]): T[] {
  return [...apps].sort(
    (a, b) => newestFirst(a.lastRead, b.lastRead) || a.name.localeCompare(b.name, "en", { numeric: true })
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

/** When an app last read, in the words a row shows: a time, or "Never read". */
export function appLastReadPhrase(app: Pick<AppAccess, "lastRead">, now: number): string {
  return lastReadPhrase(app.lastRead, { language: "en-US", now, zone: 0 });
}

function lastReadPhrase(at: string | null, options: Parameters<typeof relativeTime>[1]): string {
  return at ? `Read ${relativeTime(at, options)}` : "Never read";
}

/** The second line of an app's row, wherever apps are listed: an app nobody confirmed says so before its details. */
export function appSecondLine(
  app: Pick<AppAccess, "connections" | "name" | "place" | "sharesName" | "state" | "verified">,
  detail: string
): ReactNode {
  return secondLine(app, detail, "en-US");
}

function secondLine(app: Parameters<typeof appSecondLine>[0], detail: string, language: string): ReactNode {
  if (app.state !== "reading" || app.verified) return detail;
  const joined = appActiveConnections(app).length;
  // What is known, in quiet text; only a name that passes for a verified app's gets the attention mark.
  const known = [joined > 1 ? appConnectionsLine(joined, language) : "", appOriginUnconfirmedLine(app), detail].filter(Boolean).join(" · ");
  return (
    <span>
      {known}
      {app.sharesName ? <> <StateMark tone="attention">{appNameSharedLine(app.name)}</StateMark></> : null}
    </span>
  );
}

/** Every row of the list says when the app last read (or that it never did) and what it can read, and ends in a chevron. */
export function appRowData(
  app: AppAccess,
  options: { clock?: PersonClock | null; demo?: string | undefined; language?: string; now: number; stopped?: boolean; presentation?: AppPresentationRow | undefined }
): ListRowData {
  const { clock, demo, language = "en-US", now, stopped = false, presentation } = options;
  const relativeOptions = { language, now, zone: clock ? zoneOfClock(clock) : 0 };
  const href = `/apps/${encodeURIComponent(app.hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`;
  if (app.localSignIns && app.state === "reading" && !stopped) {
    const count = appActiveConnections(app).length;
    return {
      id: app.hrefId, title: `${app.name} on this computer`,
      second: `${countWords(count, { one: "sign-in", other: "sign-ins" }, language)} · not confirmed`,
      href, label: "app",
    };
  }
  const grouped = presentation && presentation.earlier.length > 0 ? presentation : null;
  const sources = grouped?.sources;
  const detail = [
    appOriginLine(app),
    lastReadPhrase((grouped ?? app).lastRead, relativeOptions),
    sources ? (sources.length > 2 ? countWords(sources.length, { one: "data source", other: "data sources" }, language) : joinList(sources, language) || "No data sources") : readsPhrase(app, language),
    grouped ? "" : appAccessEndingSoon(app, clock, now, language),
  ].filter(Boolean).join(" · ");
  const second = stopped
    ? `${app.stoppedReason === "expired" ? "Ended" : "Removed"}${app.stoppedAt ? ` ${relativeTime(app.stoppedAt, relativeOptions)}` : ""}`
    : secondLine(app, detail, language);
  return { id: app.hrefId, title: app.name, second, href, label: "app" };
}
