"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { appAccessLines, appPlaceLine } from "./app-access-words.ts";
import { Row } from "../components/row.tsx";
import { personDate } from "../history/day-cut.ts";
import { useState } from "react";
import { type AppAccess, formatAppLastRead } from "./app-access.ts";
export function sourcePhrase(names: readonly string[]) {
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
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
  stopped = false,
  query = "",
}: {
  apps: readonly AppAccess[];
  demo?: string;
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
          second={[
            appPlaceLine(app),
            ...(stopped
              ? [`${app.stoppedReason === "expired" ? "Ended" : "Removed"}${app.stoppedAt ? ` ${formatAppLastRead(app.stoppedAt)}` : ""}`]
              : [
                  `Can read ${sourcePhrase(appAccessLines(app))}`,
                  `${app.lastRead ? `Last read ${formatAppLastRead(app.lastRead)}` : "Has not read anything yet"}${app.expiresAt ? ` · ${accessEnd(app.expiresAt, Date.now(), app.offset)}` : ""}`,
                ]),
          ].filter(Boolean).join(" · ")}
        />
      ))}
      {stopped && filtered.length > 5 && !showAll ? (
        <Row name={`Show all ${filtered.length}`} onClick={() => setShowAll(true)} />
      ) : null}
    </>
  );
}
