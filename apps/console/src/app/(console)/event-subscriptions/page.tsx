// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PendingButton } from "../components/pending-button.tsx";
import { SupportCopy } from "../components/support-copy.tsx";

import { ListPage } from "../components/page-kinds.tsx"
import Link from "next/link"
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx"
import { appNamesByClientId } from "../grants/app-access.ts"
import {
  getClientEventSubscription,
  listClientEventSubscriptions,
  listGrants,
  listOwnerIssuedClients,
  type ClientEventSubscriptionSummary,
  type ClientEventSubscriptionDetail,
} from "../lib/ref-client.ts"
import { WebhookList } from "./webhook-view.tsx"
import { type WebhookScope, buildWebhookPractice, practiceWebhookScope } from "./webhook-model.ts"
import { settingsTrail } from "../settings/settings-trail.ts"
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
        listGrants({ limit: 200 }).catch(() => ({ data: [] })),
        listOwnerIssuedClients().catch(() => ({ data: [] })),
      ])
      rows = await Promise.all(list.data.map(async row => {
        const detail = await getClientEventSubscription(row.subscription_id).catch(() => null);
        return { ...row, ...(detail ? { scope: detail.scope } : {}) };
      }))
      names = Object.fromEntries(appNamesByClientId(grants.data, clients.data))
      if (params.peek)
        peek = await getClientEventSubscription(params.peek).catch(() => null)
    } catch (error) {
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
        trail={settingsTrail("Webhooks")}
      >
        {rows.length > 5 || params.status ? <form
          action="/event-subscriptions"
          method="get"
          className="rr-g-buttons"
        >
          <label htmlFor="webhook-status">Status</label>
          <select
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
            <option value="disabled_failure">The last message did not arrive</option>
          </select>
          <PendingButton tone="outlined" pendingLabel="Working…">
            Apply
          </PendingButton>
        </form> : null}
        {failed ? (
          <div>
          <p>
            This could not be loaded.{" "}
            <Link href="/event-subscriptions">Try again</Link>.
          </p>
          <SupportCopy details={loadError} />
          </div>
        ) : (
          <WebhookList rows={rows} names={names} practice={Boolean(practice)} peek={peek} detailError={params.disable_error} />
        )}
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
