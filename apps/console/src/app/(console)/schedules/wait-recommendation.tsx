"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "../components/button.tsx";
import { MANUAL_SCHEDULE_WORDS } from "../lib/source-status-words.ts";
import { pauseScheduleAction } from "./actions.ts";

export function WaitRecommendation({ connectorId, connectionId, displayName }: { connectorId: string; connectionId: string; displayName: string }) {
  const [done,setDone] = useState(false);
  const [failed,setFailed] = useState(false);
  const [pending,start] = useTransition();
  const router = useRouter();
  if (done) return null;
  return <div className="rr-g-stack">
    <p>{displayName} has waited for you at each of its last 3 scheduled syncs.</p>
    <Button tone="outlined" type="button" disabled={pending} onClick={() => start(async () => {
      setFailed(false);
      try {
        const result = await pauseScheduleAction(connectorId, connectionId);
        if (!result.ok) { setFailed(true); return; }
        setDone(true);
        router.refresh();
      } catch { setFailed(true); }
    })}>{MANUAL_SCHEDULE_WORDS}</Button>
    {failed ? <p role="status">Couldn’t change the schedule. Try again.</p> : null}
  </div>;
}
