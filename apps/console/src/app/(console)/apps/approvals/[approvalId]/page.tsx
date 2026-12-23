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
import { approvalHeadlineName } from "@pdpp/display";
import { appSourceNamer, pendingApprovalAppName } from "../../app-access.ts";
import { loadGrantConnectorManifests } from "../../load-grant-connector-manifests.ts";
import { ConsentFinished, ConsentUnavailable } from "../../../../../components/consent-screen/consent-screen-client.tsx";
import { ApprovalReview, hostedApprovalHref } from "./approval-review.tsx";
import { requestIdentityUnreadable } from "../../request-identity.ts";
import { readPersonDateSettings } from "../../../history/server-day.ts";

export const dynamic = "force-dynamic";

const currentTime = () => Date.now();

/** The server has no review yet: the app named no account and the person has several. */
const needsAccountChoice = (error: unknown) =>
  (error as { bodyText?: string } | null)?.bodyText?.includes('"account_choice_required"') === true;

type Settled<T> = { value: T } | { error: unknown };
/** A lookup started early: its failure waits in the result until the page needs the answer, and is raised only then. */
const settled = <T,>(lookup: Promise<T>): Promise<Settled<T>> => lookup.then((value) => ({ value }), (error: unknown) => ({ error }));
function unsettled<T>(result: Settled<T>): T {
  if ("error" in result) throw result.error;
  return result.value;
}

export default async function ApprovalReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ approvalId: string }>;
  searchParams: Promise<{ approval_error?: string; confirm?: string; technical?: string }>;
}) {
  const [{ approvalId }, query] = await Promise.all([params, searchParams]);
  // Every lookup starts now, so the page waits for the slowest one and not for all of them in turn. A lookup the page
  // turns out not to need (a damaged request has no review to fetch) is simply not read; its failure is not raised.
  const reviewRead = settled(getPendingApprovalReview(approvalId));
  const manifestsRead = settled(loadGrantConnectorManifests());
  const personRead = settled(readPersonDateSettings());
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
    detail = unsettled(await reviewRead);
    manifestRead = unsettled(await manifestsRead);
  } catch (err) {
    // The server's approval page asks which account, then shows the review.
    if (needsAccountChoice(err)) redirect(hostedApprovalHref(approvalId));
    if (!(err instanceof RefNotFoundError)) throw err;
    const outcome = await findApprovalOutcome(approvalId);
    if (!outcome || outcome.state === "waiting") notFound();
    // A decided request carries only the app's name and, when DataConnect verified it, the address. The name is used
    // in these sentences on the same terms as the headline: only when that address was verified.
    const vouchedName = approvalHeadlineName({ name: outcome.name ? pendingApprovalAppName(outcome.name, "") : null, verifiedHost: outcome.address });
    if (outcome.state === "expired") {
      // An expired request names the app it still knows; the generic words stay only when the name is gone.
      const knownName = outcome.name ? pendingApprovalAppName(outcome.name, "") || null : null;
      return <ConsentUnavailable kind="expired" expiredReview={{ appName: knownName }} />;
    }
    const allowed = outcome.state === "approved";
    const refusedByOwner = outcome.refusedByOwner === true;
    return <ConsentFinished allowed={allowed} appName={vouchedName} reopened={{ refusedByOwner }} />;
  }
  // Bind the refusal type to the same request that the owner opened, even on the special no-record page.
  const denialKind = listed?.approval_id === approvalId ? listed.kind : detail.approval_id === approvalId ? detail.kind : undefined;
  // Allow was pressed for an app the server has no record of: there is nothing to approve, only to remove.
  if (detail.kind === "consent" && denialKind === "consent" && query.approval_error && noRecordOfApp(query.approval_error)) {
    return (
      <RecordroomShellWithPalette>
        <NoRecordRequestPage approvalId={approvalId} denyAction={denyPendingApprovalAction} serverAnswer={query.approval_error} />
      </RecordroomShellWithPalette>
    );
  }
  const { manifests: connectorManifests, unavailable: connectorDetailsUnavailable } = manifestRead;
  const manifestsByIconId = new Map<string, (typeof connectorManifests)[number] | null>();
  for (const manifest of connectorManifests) {
    for (const id of new Set([manifest.connector_id, manifest.source?.id, manifest.connector_key])) {
      if (!id) continue;
      // A source ID can be declared by several connectors. Leave an ambiguous
      // mark to the source resolver instead of picking an installed logo by order.
      manifestsByIconId.set(id, manifestsByIconId.has(id) ? null : manifest);
    }
  }
  const connectorIcons = Object.fromEntries([...manifestsByIconId].map(([id, manifest]) => [id, manifest?.icon ?? null]));
  // The page was asked for one request. What it found from the exact lookup and from the pending list must be
  // that same request, of the same kind, before an owner-device request can be allowed here.
  // `listed === null` (the list is unavailable, or has no row for this id) is the exact-lookup fallback: the
  // exact lookup alone is accepted, with no client name from the list. Allow still needs the typed device
  // code, and the server checks that code against this exact request (as-device-decision).
  const requestsAgree =
    detail.approval_id === approvalId && (listed === null || (listed.approval_id === detail.approval_id && listed.kind === detail.kind));
  const detailClientId = detail.kind === "consent" ? detail.approval_review.client.client_id : detail.client_id;
  // Only a list row for this very request (same id, kind and app) can say who is asking. A row that does not match
  // the reviewed request is not evidence about it, and the reviewed request's own app id decides what could be checked.
  const boundRow = requestsAgree && listed !== null && listed.client_id === detailClientId ? listed : null;
  const client = boundRow?.client ?? null;
  // A consent request that names an app but has no facts about it, or whose list could not be read at all, means the
  // check could not be made.
  const identityUnreadable = requestIdentityUnreadable(
    { client, client_id: detailClientId, kind: detail.kind },
    clientListFailed,
  );
  const person = unsettled(await personRead);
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
        requestedApprovalId={approvalId}
        listedRequest={listed}
        nameSource={appSourceNamer(connectorManifests)}
        person={person}
        now={now}
      />
    </RecordroomShellWithPalette>
  );
}
