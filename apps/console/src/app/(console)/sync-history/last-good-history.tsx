// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useState, type ReactNode } from "react";
import { LivePoller } from "../components/live-poller.tsx";
import { DayCut } from "../history/day-cut-client.tsx";

type GoodRead = { content: ReactNode; active: boolean };

/** Retain the mounted list for a transient read failure, only for this page's lifetime. */
export function LastGoodHistory({ read, transient, fallback }: { read: GoodRead | null; transient: boolean; fallback: ReactNode }) {
  const [last, setLast] = useState(read);
  if (read !== null && read !== last) setLast(read);
  if (read === null && !transient && last !== null) setLast(null);
  const shown = read ?? (transient ? last : null);
  if (!shown) return fallback;
  return <>
    <DayCut />
    <LivePoller enabled={shown.active || read === null} />
    {read === null ? <p role="status">Couldn’t update sync history. Showing the last available history.</p> : null}
    {shown.content}
  </>;
}
