"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { PersonClock } from "../history/day-cut.ts";
import { RowList } from "../components/row.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import type { AppAccess } from "./app-access.ts";
import type { AppPresentationRow } from "./app-presentation.ts";
import { appRowData } from "./app-rows.tsx";
/** Apps that no longer have access are history: at most this many are shown. */
export const MAX_STOPPED_SHOWN = 3;
export function AppAccessList({
  apps,
  clock,
  demo,
  language,
  now,
  stopped = false,
  query = "",
  presentation,
  listed = apps,
}: {
  apps: readonly AppAccess[];
  clock?: PersonClock | null;
  demo?: string;
  language: string;
  now: number;
  stopped?: boolean;
  query?: string;
  presentation?: ReadonlyMap<string, AppPresentationRow> | undefined;
  /** Every app the page lists, when this is one part of it: names are compared across all of them. */
  listed?: readonly AppAccess[];
}) {
  const { zone } = usePersonDate();
  const filtered = apps.filter((app) => {
    // A grouped row is searched by what the whole group represents: every registration's name and place.
    const group = presentation?.get(app.hrefId);
    return (group?.searchText || `${app.name} ${app.place}`).toLowerCase().includes(query.toLowerCase());
  });
  const visible = stopped ? filtered.slice(0, MAX_STOPPED_SHOWN) : filtered;
  return <RowList rows={visible.map((app) => appRowData(app, { clock, demo, language, now, stopped, presentation: presentation?.get(app.hrefId), zone, namesakes: listed.filter((other) => other.name === app.name) }))} />;
}
