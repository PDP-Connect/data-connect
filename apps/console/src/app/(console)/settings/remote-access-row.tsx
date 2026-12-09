"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { requestReachability } from "./reachability-client.ts";
import { remoteAccessRowNeedsAttention, remoteAccessRowWords } from "./remote-access-summary.ts";
import { buildSettingsPractice } from "./settings-practice.ts";
import { BoundedLoading } from "../components/bounded-loading.tsx";
import { Row } from "../components/row.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { StateMark } from "../components/state-mark.tsx";

// One line for Remote access, read once from the same route the card reads.
export function RemoteAccessRow({ practiceName }: { practiceName?: string }) {
  const [state, setState] = useState<string | null>(null);
  const [attention, setAttention] = useState(false);
  const dates = usePersonDate();
  useEffect(() => {
    let active = true;
    const request = (practiceName ? buildSettingsPractice(practiceName)?.request : null) ?? requestReachability;
    void request("/state").then(
      (result) => { if (active) { setState(remoteAccessRowWords(result, dates)); setAttention(remoteAccessRowNeedsAttention(result)); } },
      () => { if (active) setState("Could not check"); },
    );
    return () => { active = false; };
  }, [practiceName, dates]);
  return (
    <Row href="/settings/remote-access" name="Remote access" second={attention ? <StateMark tone="attention">{state}</StateMark> : state}>
      {state === null ? <BoundedLoading><p className="rr-g-second" role="status">Checking…</p></BoundedLoading> : null}
    </Row>
  );
}
