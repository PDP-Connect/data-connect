// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { ThingPage } from "../../components/page-kinds.tsx"
import { notFound } from "next/navigation"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import {
  getClientEventSubscription,
  listGrants,
  listOwnerIssuedClients,
} from "../../lib/ref-client.ts"
import { appNamesByClientId } from "../../grants/app-access.ts"
import { WebhookDetail } from "../webhook-view.tsx"
export const dynamic = "force-dynamic"
export default async function WebhookPage({
  params,
  searchParams,
}: {
  params: Promise<{ subscriptionId: string }>
  searchParams: Promise<{ disable_error?: string }>
}) {
  const { subscriptionId } = await params
  const query = await searchParams
  const subscription = await getClientEventSubscription(subscriptionId)
  if (!subscription) notFound()
  const [grants, clients] = await Promise.all([
    listGrants({ client_id: subscription.client_id }).catch(() => ({
      data: [],
    })),
    listOwnerIssuedClients().catch(() => ({ data: [] })),
  ])
  const name = appNamesByClientId(grants.data, clients.data).get(
    subscription.client_id
  )
  return (
    <RecordroomShellWithPalette>
      <ThingPage
        title="Webhook"
        trail={[{ href: "/settings", label: "Settings" }, { href: "/event-subscriptions", label: "All webhooks" }]}
      >
        <WebhookDetail
          row={subscription}
          name={name}
          error={query.disable_error}
        />
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
