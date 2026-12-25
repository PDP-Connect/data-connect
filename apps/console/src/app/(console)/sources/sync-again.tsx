"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one way a removed data source comes back, on the list's row and on its own page.

import { Button } from "../components/button.tsx";
import { PendingButton } from "../components/pending-button.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import type { RefCountState } from "../lib/ref-client.ts";
import { reactivateRecordCopy } from "./sources-view-model.ts";
import "./sources-view.css";

export type FormAction = (formData: FormData) => void | Promise<void>;
export type Records = { totalRecords: number; totalRecordsState?: RefCountState | undefined };

export function ReactivateCeremony({ connectionId, action, totalRecords, totalRecordsState, onCancel }: Records & {
  connectionId: string;
  action: FormAction;
  onCancel: () => void;
}) {
  const { language } = usePersonDate();
  const records = reactivateRecordCopy(totalRecords, totalRecordsState, language);
  return (
    <form action={action} aria-label="Confirm sync again" className="rr-s-confirm" data-testid="sources-reactivate-ceremony">
      <input name="connection_id" type="hidden" value={connectionId} />
      <p>You may need to sign in again. After that, this data source syncs as it did before. Your {records} kept.</p>
      <div className="rr-s-confirm__actions">
        <Button onClick={onCancel} type="button" tone="outlined">Cancel</Button>
        <PendingButton tone="outlined" type="submit" pendingLabel="Working…">Sync again</PendingButton>
      </div>
    </form>
  );
}
