"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { PersonClock } from "../history/day-cut.ts";
import { RowList } from "../components/row.tsx";
import type { AppAccess } from "./app-access.ts";
import { appRowData } from "./app-rows.tsx";
/** Apps that no longer have access are history: at most this many are shown. */
export const MAX_STOPPED_SHOWN = 3;
export function AppAccessList({
  apps,
  clock,
  demo,
  now,
  stopped = false,
  query = "",
}: {
  apps: readonly AppAccess[];
  clock?: PersonClock | null;
  demo?: string;
  now: number;
  stopped?: boolean;
  query?: string;
}) {
  const filtered = apps.filter((app) => `${app.name} ${app.place}`.toLowerCase().includes(query.toLowerCase()));
  const visible = stopped ? filtered.slice(0, MAX_STOPPED_SHOWN) : filtered;
  return <RowList rows={visible.map((app) => appRowData(app, { clock, demo, now, stopped }))} />;
}
