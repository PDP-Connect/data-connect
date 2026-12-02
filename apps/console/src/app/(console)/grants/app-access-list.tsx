"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row, RowList } from "../components/row.tsx";
import { useState } from "react";
import type { AppAccess } from "./app-access.ts";
import { appRowData } from "./app-rows.tsx";
export function AppAccessList({
  apps,
  demo,
  now,
  stopped = false,
  query = "",
  markUnverified = false,
}: {
  apps: readonly AppAccess[];
  demo?: string;
  now: number;
  stopped?: boolean;
  query?: string;
  /** Mark the apps whose "not verified" differs from the rest (see `unverifiedIsNormal`). */
  markUnverified?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const filtered = apps.filter((app) => `${app.name} ${app.place}`.toLowerCase().includes(query.toLowerCase()));
  const visible = stopped && !showAll ? filtered.slice(0, 5) : filtered;
  return (
    <>
      <RowList rows={visible.map((app) => appRowData(app, { demo, now, stopped, markUnverified }))} />
      {stopped && filtered.length > 5 && !showAll ? (
        <Row name={`Show all ${filtered.length}`} onClick={() => setShowAll(true)} />
      ) : null}
    </>
  );
}
