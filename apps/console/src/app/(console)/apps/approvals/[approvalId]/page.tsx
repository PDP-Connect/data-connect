// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { notFound, redirect } from "next/navigation";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import {
  type ApprovalReview as ApprovalReviewData,
  findApprovalOutcome,
  getPendingApprovalReview,
  listPendingApprovals,
  RefNotFoundError,
} from "../../../lib/ref-client.ts";
import { approveReviewedPendingApprovalAction, denyPendingApprovalAction } from "../../pending-actions.ts";
import { DamagedRequestPage } from "../../damaged-request.tsx";
import { NoRecordRequestPage } from "../../no-record-request.tsx";
import { noRecordOfApp } from "../../no-record-request-words.ts";
import { appSourceNamer, pendingApprovalAppName } from "../../app-access.ts";
import { loadGrantConnectorManifests } from "../../load-grant-connector-manifests.ts";
import { ConsentFinished, ConsentUnavailable } from "../../../../../components/consent-screen/consent-screen-client.tsx";
import { ApprovalReview, hostedApprovalHref } from "./approval-review.tsx";
import { requestIdentityUnreadable } from "../../request-identity.ts";
import { readPersonDateSettings } from "../../../history/server-day.ts";

export const dynamic = "force-dynamic";

const currentTime = () => Date.now();

export default async function ApprovalReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ approvalId: string }>;
  searchParams: Promise<{ approval_error?: string; confirm?: string; technical?: string }>;
}) {
  const [{ approvalId }, query] = await Promise.all([params, searchParams]);
  // One read of the approvals list says who is asking. If that read fails the page still decides on what it has,
  // and says it could not check who is asking.
  const { failed: clientListFailed, row: listed } = await listPendingApprovals()
    .then((list) => ({ failed: false, row: list.data.find((approval) => approval.approval_id === approvalId) ?? null }))
    .catch(() => ({ failed: true, row: null }));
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
  let detail: ApprovalReviewData;
  let manifestRead: Awaited<ReturnType<typeof loadGrantConnectorManifests>>;
  try {
    [detail, manifestRead] = await Promise.all([
      getPendingApprovalReview(approvalId),
      loadGrantConnectorManifests(),
    ]);
  } catch (err) {
    if (!(err instanceof RefNotFoundError)) throw err;
    const outcome = await findApprovalOutcome(approvalId);
    if (!outcome || outcome.state === "waiting") notFound();
    if (outcome.state === "expired") {
      return <ConsentUnavailable kind="expired" expiredReview={{ appName: pendingApprovalAppName(outcome.name, "the app") }} />;
    }
    const allowed = outcome.state === "approved";
    const refusedByOwner = outcome.refusedByOwner === true;
    const appName = pendingApprovalAppName(outcome.name, allowed || refusedByOwner ? "this app" : "This app");
    return <ConsentFinished allowed={allowed} appName={appName} reopened={{ refusedByOwner }} />;
  }
  // Allow was pressed for an app the server has no record of: there is nothing to approve, only to remove.
  if (detail.kind === "consent" && query.approval_error && noRecordOfApp(query.approval_error)) {
    return (
      <RecordroomShellWithPalette>
        <NoRecordRequestPage approvalId={approvalId} denyAction={denyPendingApprovalAction} serverAnswer={query.approval_error} />
      </RecordroomShellWithPalette>
    );
  }
  const { manifests: connectorManifests, unavailable: connectorDetailsUnavailable } = manifestRead;
  const connectorIcons = Object.fromEntries(
    connectorManifests.flatMap((manifest) => [
      [manifest.connector_id, manifest.icon] as const,
      ...(manifest.connector_key ? ([[manifest.connector_key, manifest.icon]] as const) : []),
    ])
  );
  // The page was asked for one request. What it found from the exact lookup and from the pending list must be
  // that same request, of the same kind, before an owner-device request can be allowed here.
  // `listed === null` (the list is unavailable, or has no row for this id) is the exact-lookup fallback: the
  // exact lookup alone is accepted, with no client name from the list. Allow still needs the typed device
  // code, and the server checks that code against this exact request (as-device-decision).
  const requestsAgree =
    detail.approval_id === approvalId && (listed === null || (listed.approval_id === detail.approval_id && listed.kind === detail.kind));
  const detailClientId = detail.kind === "consent" ? detail.approval_review.client.client_id : detail.client_id;
  const client = requestsAgree && listed?.client_id === detailClientId ? listed.client ?? null : null;
  // Who is asking is read from the listed row's own facts: a row that names an app but carries none, or a list that
  // could not be read at all, means the check could not be made.
  const identityUnreadable = requestIdentityUnreadable(
    listed ? { client: listed.client ?? null, client_id: listed.client_id, kind: listed.kind } : { client: null, client_id: null, kind: detail.kind },
    clientListFailed,
  );
  const person = await readPersonDateSettings();
  const now = currentTime();
  return (
    <RecordroomShellWithPalette>
      <ApprovalReview
        approveAction={approveReviewedPendingApprovalAction}
        client={client}
        identityUnreadable={identityUnreadable}
        confirm={!query.approval_error && query.confirm === "1"}
        connectorDetailsUnavailable={connectorDetailsUnavailable}
        connectorIcons={connectorIcons}
        connectorManifests={connectorManifests}
        denyAction={denyPendingApprovalAction}
        detail={detail}
        error={query.approval_error}
        technical={query.technical === "1"}
        canAllow={requestsAgree}
        nameSource={appSourceNamer(connectorManifests)}
        person={person}
        now={now}
      />
    </RecordroomShellWithPalette>
  );
}
