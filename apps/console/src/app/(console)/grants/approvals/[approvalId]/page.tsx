// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { notFound, redirect } from "next/navigation";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import {
  type ApprovalReview as ApprovalReviewData,
  getPendingApprovalReview,
  listPendingApprovals,
  RefNotFoundError,
} from "../../../lib/ref-client.ts";
import { listConnectorManifests } from "../../../lib/rs-client.ts";
import { approveReviewedPendingApprovalAction, denyPendingApprovalAction } from "../../pending-actions.ts";
import { DamagedRequestPage } from "../../damaged-request.tsx";
import { ApprovalReview, hostedApprovalHref } from "./approval-review.tsx";

export const dynamic = "force-dynamic";

export default async function ApprovalReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ approvalId: string }>;
  searchParams: Promise<{ approval_error?: string; confirm?: string }>;
}) {
  const [{ approvalId }, query] = await Promise.all([params, searchParams]);
  let detail: ApprovalReviewData;
  // One read of the approvals list says who is asking and whether the request can be read at all.
  // If that read fails the page still decides on what it has.
  let clientUnreadable = false;
  const listed = await listPendingApprovals()
    .then((list) => list.data.find((approval) => approval.approval_id === approvalId) ?? null)
    .catch(() => {
      clientUnreadable = true;
      return null;
    });
  // A damaged request has no review to fetch; the page offers only to dismiss it.
  if (listed?.kind === "consent" && listed.damaged) {
    return (
      <RecordroomShellWithPalette>
        <DamagedRequestPage approvalId={approvalId} denyAction={denyPendingApprovalAction} />
      </RecordroomShellWithPalette>
    );
  }
  if (listed?.kind === "consent" && listed.batch) {
    redirect(hostedApprovalHref(approvalId));
  }
  const connectorManifests = await listConnectorManifests();
  const connectorIcons = Object.fromEntries(
    connectorManifests.flatMap((manifest) => [
      [manifest.connector_id, manifest.icon] as const,
      ...(manifest.connector_key ? ([[manifest.connector_key, manifest.icon]] as const) : []),
    ])
  );
  try {
    detail = await getPendingApprovalReview(approvalId);
  } catch (err) {
    if (err instanceof RefNotFoundError) {
      notFound();
    }
    throw err;
  }
  const client = listed?.client ?? null;
  return (
    <RecordroomShellWithPalette>
      <ApprovalReview
        approveAction={approveReviewedPendingApprovalAction}
        client={client}
        clientUnreadable={clientUnreadable}
        confirm={!query.approval_error && query.confirm === "1"}
        connectorIcons={connectorIcons}
        denyAction={denyPendingApprovalAction}
        detail={detail}
        error={query.approval_error}
      />
    </RecordroomShellWithPalette>
  );
}
