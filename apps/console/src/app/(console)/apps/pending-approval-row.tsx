"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../components/pending-button.tsx";
import { Caption, IcTimestamp } from "@pdpp/brand-react";
import { approvalLabels } from "@pdpp/display";
import { formatCount } from "@pdpp/display/plain-words";
import { usePersonDate } from "../history/person-date-context.tsx";
import Link from "next/link";
import { useState } from "react";
import type { PendingApproval } from "../lib/ref-client.ts";
import { appSourceName } from "./app-access.ts";
import { Button, buttonClass } from "../components/button.tsx";
import { pendingClientIdentity } from "./app-access-words.ts";
import { denyDialogWords, requestIdentityUnreadable } from "./request-identity.ts";
import { DamagedRequestRow } from "./damaged-request.tsx";

/** Queue row only. It can route to review or deny; grant issuance is absent. */
export function PendingApprovalRow({
  approval,
  appName,
  reviewHref,
  sourceName,
  denyAction,
  requests = [approval],
}: {
  approval: PendingApproval;
  requests?: PendingApproval[];
  appName: string;
  reviewHref?: string;
  sourceName?: string;
  connectorIcons?: Readonly<Record<string, import("@pdpp/brand-react").ConnectorIconLike | null | undefined>>;
  denyAction: (formData: FormData) => void | Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const { language } = usePersonDate();
  if (approval.kind === "consent" && approval.damaged) {
    return <DamagedRequestRow approval={approval} denyAction={denyAction} />;
  }
  const unchecked = requestIdentityUnreadable(approval);
  const identity = pendingClientIdentity(appName, approval.client, unchecked);
  const deny = denyDialogWords(appName, unchecked);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline" data-pending-approval="">
      <p className="rr-g-text-small break-words font-medium text-foreground">
        <bdi>{identity.title}</bdi>
        {requests.length > 1 && ` · ${formatCount(requests.length, language)} requests`}
      </p>
      <div className="col-span-2 row-start-2 min-w-0 sm:col-span-1">
        {identity.address ? <p className="rr-g-text-small break-words text-muted-foreground"><bdi>{identity.address}</bdi></p> : null}
        {identity.warning ? <p className="rr-g-text-small text-muted-foreground">{identity.warning}</p> : null}
        <p className="rr-g-text-small mt-1 text-muted-foreground">
          {approval.grant_preview?.source
            ? `Wants to read ${sourceName ?? appSourceName(approval.grant_preview.source)}`
            : "Wants to read your data"}
        </p>
        <p className="rr-g-text-small text-muted-foreground"><IcTimestamp value={approval.created_at} /></p>
        {requests.length > 1 ? <Link className="ml-3 text-primary" href={reviewHref || `/apps/approvals/${encodeURIComponent(requests[1]?.approval_id || approval.approval_id)}`}>{formatCount(requests.length - 1, language)} more requests</Link> : null}
      </div>
      <div className="col-start-2 row-start-1 flex items-baseline gap-2 whitespace-nowrap">
        <Link
          className={buttonClass({ tone: "filled" })}
          href={reviewHref || `/apps/approvals/${encodeURIComponent(approval.approval_id)}`}
        >
          Review
        </Link>
        {!confirming ? (
          <Button tone="link" onClick={() => setConfirming(true)} type="button">
            {approvalLabels.deny}
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <div aria-label={deny.label} className="col-span-2" role="alertdialog">
          <div className="mt-2 rounded-md border border-border-strong p-3">
            <Caption as="p" className="text-foreground">
              {deny.text}
            </Caption>
            <form action={denyAction} className="mt-3 flex flex-wrap gap-2">
              <input
                name="requests"
                type="hidden"
                value={JSON.stringify(
                  requests.map((request) => ({ approvalId: request.approval_id, kind: request.kind }))
                )}
              />
              <input name="kind" type="hidden" value={approval.kind} />
              <input name="approval_id" type="hidden" value={approval.approval_id} />
              <input name="deny_confirmation" type="hidden" value="yes" />
              <PendingButton tone="danger" type="submit" pendingLabel="Working…">
                {approvalLabels.deny}
              </PendingButton>
              <Button tone="outlined" onClick={() => setConfirming(false)} type="button">
                Cancel
              </Button>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
