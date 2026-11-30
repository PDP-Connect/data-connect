// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcTimestamp } from "@pdpp/brand-react";
import { PendingButton } from "../components/pending-button.tsx";
import { TaskPage } from "../components/page-kinds.tsx";
import { RowGroup } from "../components/row.tsx";
import type { PendingApproval } from "../lib/ref-client.ts";
import { DAMAGED_REQUEST_LINE } from "./damaged-request-words.ts";

function DismissForm({
  approvalId,
  denyAction,
}: {
  approvalId: string;
  denyAction: (formData: FormData) => void | Promise<void>;
}) {
  return (
    <form action={denyAction}>
      <input name="approval_id" type="hidden" value={approvalId} />
      <input name="kind" type="hidden" value="consent" />
      <input name="deny_confirmation" type="hidden" value="yes" />
      <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
        Dismiss
      </PendingButton>
    </form>
  );
}

/** A queue row for a request that cannot be read: it says so and offers only Dismiss. */
export function DamagedRequestRow({
  approval,
  denyAction,
}: {
  approval: PendingApproval;
  denyAction: (formData: FormData) => void | Promise<void>;
}) {
  return (
    <div className="grid gap-3 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
      <div className="min-w-0">
        <p className="font-medium text-[15px] text-foreground">A request that can't be read</p>
        <p className="mt-1 text-[13px] text-muted-foreground">{DAMAGED_REQUEST_LINE}</p>
        <IcTimestamp value={approval.created_at} />
      </div>
      <DismissForm approvalId={approval.approval_id} denyAction={denyAction} />
    </div>
  );
}

/** The review page for a request that cannot be read: no Allow control, only Dismiss. */
export function DamagedRequestPage({
  approvalId,
  denyAction,
}: {
  approvalId: string;
  denyAction: (formData: FormData) => void | Promise<void>;
}) {
  return (
    <TaskPage submit={<DismissForm approvalId={approvalId} denyAction={denyAction} />} title="A request that can't be read">
      <RowGroup label="This request">
        <p>{DAMAGED_REQUEST_LINE}</p>
      </RowGroup>
    </TaskPage>
  );
}
