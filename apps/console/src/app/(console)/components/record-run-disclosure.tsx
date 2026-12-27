// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { createContext, useContext, useEffect, useState, type ReactNode, type Dispatch, type SetStateAction } from "react";

const OpenRuns = createContext<[Set<string>, Dispatch<SetStateAction<Set<string>>>] | null>(null);

/** Only disclosure choices, not record data, survive a refresh of this list. */
export function RecordRunOpenScope({ children }: { children: ReactNode }) {
  const state = useState(() => new Set<string>());
  return <OpenRuns.Provider value={state}>{children}</OpenRuns.Provider>;
}

export function RecordRunDisclosure({ memberIds, open, summary, children }: {
  memberIds?: readonly string[];
  open?: boolean;
  summary: ReactNode;
  children: ReactNode;
}) {
  const scope = useContext(OpenRuns);
  const remembered = !!(scope && memberIds?.some(id => scope[0].has(id)));
  // A newly joined member inherits the disclosure choice, so removing the
  // original member later (at the edge of a bounded list) cannot close it.
  useEffect(() => {
    if (!scope || !memberIds || !remembered) return;
    scope[1](previous => memberIds.every(id => previous.has(id))
      ? previous : new Set([...previous, ...memberIds]));
  }, [scope, memberIds, remembered]);
  const managed = !!scope && !!memberIds;
  return <details className="rr-g-run" open={managed ? !!open || remembered : open}>
    <summary className="rr-g-run__summary" onClick={managed ? event => {
      event.preventDefault();
      if (open) return; // Keyboard-selected records must stay visible.
      scope![1](previous => {
        const next = new Set(previous);
        for (const id of memberIds!) {
          if (remembered) next.delete(id);
          else next.add(id);
        }
        return next;
      });
    } : undefined}>{summary}</summary>
    {children}
  </details>;
}
