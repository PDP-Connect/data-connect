// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PendingButton } from "../components/pending-button.tsx";
import { SupportCopy } from "../components/support-copy.tsx";
import { COULD_NOT_BE_LOADED } from "../components/load-failure-words.ts";

import { ListPage } from "../components/page-kinds.tsx"
import { developersTrail } from "../settings/settings-trail.ts"
import { unstable_rethrow } from "next/navigation"
import { readServerData } from "../lib/server-read.ts"
import { Select } from "../../../components/ui/select.tsx"
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx"
import { appNamesByClientId } from "../apps/app-access.ts"
import {
  getClientEventSubscription,
  listClientEventSubscriptions,
  listGrants,
  listOwnerIssuedClients,
  type ClientEventSubscriptionSummary,
  type ClientEventSubscriptionDetail,
} from "../lib/ref-client.ts"
import { WebhookList } from "../event-subscriptions/webhook-view.tsx"
import { WebhookReadNotice } from "../event-subscriptions/webhook-read-notice.tsx"
import { type WebhookScope, buildWebhookPractice, practiceWebhookScope, webhookState } from "../event-subscriptions/webhook-model.ts"
export const dynamic = "force-dynamic"
export const metadata = { title: "Webhooks" }
export default async function WebhooksPage({
  searchParams,
}: {
  searchParams: Promise<{
    demo?: string
    peek?: string
    disable_error?: string
    client_id?: string
    grant_id?: string
    status?: string
  }>
}) {
  const params = await searchParams
  const practice =
    process.env.NODE_ENV !== "production" && params.demo
      ? buildWebhookPractice(params.demo)
      : null
  let rows: Array<ClientEventSubscriptionSummary & { scope?: WebhookScope }>
  let peek: ClientEventSubscriptionDetail | null = null
  let names: Record<string, string> = {}
  let detailReadFailed = false
  let labelsFailed = false
  let scopesUnavailable = false
  const retryParams = new URLSearchParams();
  for (const key of ["peek", "client_id", "grant_id", "status"] as const) if (params[key]) retryParams.set(key, params[key]);
  const retryDetailHref = `/webhooks?${retryParams}`;
  let failed = false
  let loadError = "Webhooks could not be loaded"
  if (practice) {
    rows = practice.map((row, index) => ({ ...row, scope: practiceWebhookScope(index) }))
    names = Object.fromEntries(
      practice.map((row, index) => [
        row.client_id,
        ["Reading list", "Calendar", "Backup tool", "Notes"][index]!,
      ])
    )
    if (params.peek) {
      const row = practice.find(row => row.subscription_id === params.peek)
      if (row)
        peek = {
          ...row,
          callback_url: "https://updates.example/changes",
          recent_attempts: [],
          scope: practiceWebhookScope(practice.indexOf(row)),
          subject_id: "practice",
        }
    }
  } else {
    try {
      const [list, grants, clients] = await Promise.all([
        listClientEventSubscriptions({
          client_id: params.client_id,
          grant_id: params.grant_id,
          status: params.status,
        }),
        listGrants({ limit: 200 }).catch((error) => { unstable_rethrow(error); return null; }),
        listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; }),
      ])
      const detailRows = await Promise.all(list.data.map(async row => {
        const detailRead = await readServerData(getClientEventSubscription(row.subscription_id));
        const detail = detailRead.available ? detailRead.data : null;
        return { row: { ...row, ...(detail ? { scope: detail.scope } : {}) }, scopeAvailable: detailRead.available };
      }))
      rows = detailRows.map(detail => detail.row)
      scopesUnavailable = detailRows.some(detail => !detail.scopeAvailable)
      labelsFailed = grants === null || clients === null;
      names = Object.fromEntries(appNamesByClientId(grants?.data ?? [], clients?.data ?? []))
      if (params.peek) {
        const detailRead = await readServerData(getClientEventSubscription(params.peek));
        detailReadFailed = !detailRead.available;
        peek = detailRead.available ? detailRead.data : null;
      }
    } catch (error) {
      unstable_rethrow(error);
      if (!(error instanceof Error && error.name === "ReferenceServerUnreachableError")) throw error;
      rows = []
      failed = true
      loadError = error instanceof Error ? error.message : String(error)
    }
  }
  return (
    <RecordroomShellWithPalette>
      <ListPage
        intro="An app can ask to be told when your data changes. It gives DataConnect an address to send a short message to."
        title="Webhooks"
        trail={developersTrail({ label: "Webhooks" })}

      >
        {rows.length > 5 || params.status ? <form
          action="/webhooks"
          method="get"
          className="rr-g-buttons"
        >
          <label htmlFor="webhook-status">Status</label>
          <Select
            id="webhook-status"
            name="status"
            defaultValue={params.status || ""}
            className="rr-g-select"
          >
            <option value="">All</option>
            <option value="active">Working</option>
            <option value="pending_verification">
              Waiting for the app to confirm its address
            </option>
            <option value="disabled">Stopped</option>
            <option value="disabled_failure">{webhookState({ status: "disabled_failure", last_attempt_ok: null })}</option>
          </Select>
          <PendingButton tone="outlined" pendingLabel="Working…">
            Apply
          </PendingButton>
        </form> : null}
        {scopesUnavailable ? <WebhookReadNotice kind="scope" retryHref={retryDetailHref} /> : null}
        {detailReadFailed ? <WebhookReadNotice kind="detail" retryHref={retryDetailHref} /> : null}
        {labelsFailed ? <WebhookReadNotice kind="names" /> : null}
        {failed ? (
          <div>
          <p>
            {COULD_NOT_BE_LOADED}{" "}
            <a href="/webhooks">Try again</a>.
          </p>
          <SupportCopy kind="load_failed" />
          </div>
        ) : (
          <WebhookList rows={rows} names={names} practice={Boolean(practice)} peek={peek} detailError={params.disable_error} />
        )}
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
