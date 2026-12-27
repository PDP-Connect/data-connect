// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { createContext, useContext, useEffect, useState, type ReactNode, type Dispatch, type SetStateAction } from "react";
import { Row } from "./row.tsx";

const OpenRuns = createContext<[Set<string>, Dispatch<SetStateAction<Set<string>>>] | null>(null);

/** Only disclosure choices, not record data, survive a refresh of this list. */
export function RecordRunOpenScope({ children }: { children: ReactNode }) {
  const state = useState(() => new Set<string>());
  return <OpenRuns.Provider value={state}>{children}</OpenRuns.Provider>;
}

/** A run of records as one row that opens to them, in the way every row of a list opens (`Row expanded`). */
export function RecordRunDisclosure({ memberIds, open = false, row, children }: {
  memberIds?: readonly string[];
  /** Held open by the page: a selected record stays visible. */
  open?: boolean;
  row: { mark?: ReactNode; name: ReactNode; second: ReactNode; oneLine?: boolean; time: ReactNode };
  children: ReactNode;
}) {
  const scope = useContext(OpenRuns);
  const [ownOpen, setOwnOpen] = useState(false);
  const remembered = !!(scope && memberIds?.some(id => scope[0].has(id)));
  // A newly joined member inherits the disclosure choice, so removing the
  // original member later (at the edge of a bounded list) cannot close it.
  useEffect(() => {
    if (!scope || !memberIds || !remembered) return;
    scope[1](previous => memberIds.every(id => previous.has(id))
      ? previous : new Set([...previous, ...memberIds]));
  }, [scope, memberIds, remembered]);
  const managed = !!scope && !!memberIds;
  const shown = open || (managed ? remembered : ownOpen);
  const toggle = () => {
    if (open) return;
    if (!managed) return setOwnOpen(!ownOpen);
    scope[1](previous => {
      const next = new Set(previous);
      for (const id of memberIds) {
        if (remembered) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };
  return <div className="rr-g-run">
    <Row expanded={shown} label="record-run" onClick={toggle} showChevron={false} {...row} />
    <div className="rr-g-run__records" hidden={!shown}>{children}</div>
  </div>;
}
