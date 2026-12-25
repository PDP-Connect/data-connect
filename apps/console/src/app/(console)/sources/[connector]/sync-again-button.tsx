"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Button } from "../../components/button.tsx";
import { type FormAction, ReactivateCeremony, type Records } from "../sync-again.tsx";

/** A source page's main button for a removed source: it asks first, with the same words as the list. */
export function SyncAgain(props: Records & { connectionId: string; action: FormAction }) {
  const [asking, setAsking] = useState(false);
  return asking
    ? <ReactivateCeremony {...props} onCancel={() => setAsking(false)} />
    : <Button onClick={() => setAsking(true)} tone="filled" type="button">Sync again</Button>;
}
