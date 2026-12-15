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
import { appSourceName, canonicalReturnHost, returnHostMatchesVerifiedDomain } from "./app-access.ts";
import { Button, buttonClass } from "../components/button.tsx";
import { Row } from "../components/row.tsx";
import "./pending-approval-row.css";
import { pendingClientIdentity } from "./app-access-words.ts";
import { denyDialogWords, requestIdentityUnreadable } from "./request-identity.ts";
import { DamagedRequestRow } from "./damaged-request.tsx";

/** Identity detail stays in the shared pending row's confirmation, not the list. */
export function PendingDenyAddress({ clients, unchecked }: {
  clients: readonly PendingApproval["client"][];
  unchecked: boolean;
}) {
  if (unchecked) return null;
  // Denying a grouped row refuses every request in the group, so the confirmation names every
  // distinct return address those requests will go back to, each with its own verified warning.
  // Spellings of one host (www., port, trailing dot, case) are one address; it counts as verified
  // only when every request returning there is verified, so doubt keeps the warning.
  const addresses = new Map<string, { address: string; verified: boolean }>();
  for (const client of clients) {
    const address = client?.return_host?.trim();
    if (!address || address.toLowerCase() === "this computer") continue;
    const verified = returnHostMatchesVerifiedDomain(address, client?.verified_domain);
    const key = canonicalReturnHost(address) ?? address.toLowerCase();
    const seen = addresses.get(key);
    if (seen) seen.verified = seen.verified && verified;
    else addresses.set(key, { address, verified });
  }
  const lines = [...addresses.values()];
  if (lines.length === 0) return null;
  if (lines.length === 1) {
    const [line] = lines;
    return (
      <Caption as="p" className="text-foreground">
        Address included with this request: <bdi>{line!.address}</bdi>.
        {!line!.verified ? " DataConnect hasn’t verified this address." : null}
      </Caption>
    );
  }
  return (
    <>
      <Caption as="p" className="text-foreground">
        Addresses included with these requests:
      </Caption>
      {lines.map((line) => (
        <Caption as="p" className="text-foreground" key={line.address}>
          <bdi>{line.address}</bdi>.
          {!line.verified ? " DataConnect hasn’t verified this address." : null}
        </Caption>
      ))}
    </>
  );
}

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
  const summary = approval.grant_preview?.source
    ? `Wants to read ${sourceName ?? appSourceName(approval.grant_preview.source)}`
    : "Wants to read your data";
  const href = reviewHref || `/apps/approvals/${encodeURIComponent(approval.approval_id)}`;
  return (
    <div className="contents" data-pending-approval="">
      <Row
        action={<span className="rr-app-pending-actions">
          <Link className={buttonClass({ tone: "filled" })} href={href}>Review</Link>
          {!confirming ? <Button tone="link" onClick={() => setConfirming(true)} type="button">{approvalLabels.deny}</Button> : null}
        </span>}
        className="rr-app-pending-row"
        name={<><bdi>{identity.title}</bdi>{requests.length > 1 && ` · ${formatCount(requests.length, language)} requests`}</>}
        second={<>{summary} · <IcTimestamp value={approval.created_at} />{requests.length > 1 ? <> · <Link className="text-primary" href={reviewHref || `/apps/approvals/${encodeURIComponent(requests[1]?.approval_id || approval.approval_id)}`}>{formatCount(requests.length - 1, language)} more requests</Link></> : null}</>}
      >
      {confirming ? (
        <div aria-label={deny.label} role="alertdialog">
          <div className="mt-2 rounded-md border border-border-strong p-3">
            <Caption as="p" className="text-foreground">
              {deny.text}
            </Caption>
            <PendingDenyAddress clients={requests.map((request) => request.client)} unchecked={unchecked} />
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
      </Row>
    </div>
  );
}
