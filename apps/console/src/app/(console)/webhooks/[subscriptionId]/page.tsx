// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { developersTrail } from "../../settings/settings-trail.ts";
import { readServerData } from "../../lib/server-read.ts"
import { ThingPage } from "../../components/page-kinds.tsx"
import { StateMark } from "../../components/state-mark.tsx"
import { notFound, unstable_rethrow } from "next/navigation"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import {
  getClientEventSubscription,
  listGrants,
  listOwnerIssuedClients,
} from "../../lib/ref-client.ts"
import { appNamesByClientId } from "../../apps/app-access.ts"
import { WebhookDetail } from "../../event-subscriptions/webhook-view.tsx"
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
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
  const subscriptionRead = await readServerData(getClientEventSubscription(subscriptionId))
  if (!subscriptionRead.available) return <RecordroomShellWithPalette><ThingPage title="Webhook" trail={developersTrail({ href: "/webhooks", label: "Webhooks" }, { label: "Webhook" })}><p role="alert"><StateMark tone="attention">Could not load this webhook. <a href={`/webhooks/${encodeURIComponent(subscriptionId)}`}>Try again</a>.</StateMark></p></ThingPage></RecordroomShellWithPalette>
  const subscription = subscriptionRead.data
  if (!subscription) notFound()
  const [grants, clients] = await Promise.all([
    listGrants({ client_id: subscription.client_id }).catch((error) => { unstable_rethrow(error); return null; }),
    listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; }),
  ])
  const name = appNamesByClientId(grants?.data ?? [], clients?.data ?? []).get(
    subscription.client_id
  )
  return (
    <RecordroomShellWithPalette>
      <ThingPage
        title="Webhook"
        trail={developersTrail({ href: "/webhooks", label: "Webhooks" }, { label: "Webhook" })}
      >
        {grants === null || clients === null ? <p role="alert"><StateMark tone="attention">App names could not be loaded.</StateMark> <TryAgain /></p> : null}
        <WebhookDetail
          row={subscription}
          name={name}
          error={query.disable_error}
        />
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
