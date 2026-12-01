"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { StateMark } from "../components/state-mark.tsx";
import { Row } from "../components/row.tsx";
import { personDate } from "../history/day-cut.ts";
import { useState } from "react";
import { type AppAccess, formatAppLastRead } from "./app-access.ts";
export function sourcePhrase(names: readonly string[]) {
  return names.length > 2 ? `${names[0]} and ${names.length - 1} more` : names.join(" and ");
}
export function accessEnd(value: string | null, now = Date.now(), offset = -new Date().getTimezoneOffset()) {
  if (!value) {
    return null;
  }
  const days = Math.ceil((Date.parse(value) - now) / 86_400_000);
  return days > 0 && days <= 7
    ? `access ends in ${days} day${days === 1 ? "" : "s"}`
    : `access ends ${personDate(value, offset)}`;
}
export function AppAccessList({
  apps,
  demo,
  now,
  stopped = false,
  query = "",
}: {
  apps: readonly AppAccess[];
  demo?: string;
  now: number;
  stopped?: boolean;
  query?: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const filtered = apps.filter((app) => `${app.name} ${app.place}`.toLowerCase().includes(query.toLowerCase()));
  const visible = stopped && !showAll ? filtered.slice(0, 5) : filtered;
  return (
    <>
      {visible.map((app) => (
        <Row
          href={`/grants/${encodeURIComponent(app.hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`}
          key={app.hrefId}
          label="app"
          name={app.name}
          second={stopped
            ? `${app.stoppedReason === "expired" ? "Ended" : "Removed"}${app.stoppedAt ? ` ${formatAppLastRead(app.stoppedAt, now)}` : ""}`
            : app.verified ? sourcePhrase([...new Set(app.sources)]) : <StateMark tone="attention">Not verified</StateMark>}
          time={!stopped && app.lastRead ? `Read ${formatAppLastRead(app.lastRead, now)}` : undefined}
        />
      ))}
      {stopped && filtered.length > 5 && !showAll ? (
        <Row name={`Show all ${filtered.length}`} onClick={() => setShowAll(true)} />
      ) : null}
    </>
  );
}
