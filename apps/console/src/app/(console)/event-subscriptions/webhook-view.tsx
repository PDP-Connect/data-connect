"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PendingButton } from "../components/pending-button.tsx";
import { SupportCopy } from "../components/support-copy.tsx";
import { IcInput } from "@pdpp/brand-react";
import { useState } from "react"
import { personDateTime } from "../history/day-cut.ts"
import { usePersonDate } from "../history/person-date-context.tsx"
import type {
  ClientEventSubscriptionSummary,
  ClientEventSubscriptionDetail,
} from "../lib/ref-client.ts"
import { pendingApprovalAppName } from "../apps/app-access.ts"
import { disableSubscriptionAction } from "./disable-action.ts"
import { webhookHost, webhookNotice, type WebhookScope, webhookState } from "./webhook-model.ts"
import { EmptyRows, Row, RowGroup } from "../components/row.tsx"
import { StateMark } from "../components/state-mark.tsx"
import { Field } from "../components/field.tsx"
import { Button } from "../components/button.tsx";
export function WebhookList({
  rows,
  names,
  practice = false,
  peek,
  detailError,
}: {
  peek?: ClientEventSubscriptionDetail | null;
  detailError?: string;
  rows: Array<ClientEventSubscriptionSummary & { scope?: WebhookScope }>
  names: Record<string, string>
  practice?: boolean
}) {
  if (!rows.length)
    return (
      <RowGroup>
        <EmptyRows note="No app has asked for this." />
      </RowGroup>
    )
  return (
    <RowGroup>
      {rows.map(row => (
        <Row
          href={
            practice
              ? `/webhooks?demo=states&peek=${encodeURIComponent(row.subscription_id)}`
              : `/webhooks/${encodeURIComponent(row.subscription_id)}`
          }
          key={row.subscription_id}
          label="webhook"
          name={pendingApprovalAppName(names[row.client_id])}
          second={`${webhookState(row)} · ${webhookHost(row.callback_host)} · ${webhookNotice(row.scope)}`}
        >
          {peek?.subscription_id === row.subscription_id ? <WebhookDetail row={peek} name={names[row.client_id]} error={detailError} practice={practice} returnTo="list" /> : null}
        </Row>
      ))}
    </RowGroup>
  )
}
export function WebhookDetail({
  row,
  name,
  error,
  practice = false,
  returnTo = "detail",
}: {
  row: ClientEventSubscriptionDetail
  name?: string
  error?: string
  practice?: boolean
  returnTo?: "detail" | "list"
}) {
  const [confirm, setConfirm] = useState(false)
  const dates = usePersonDate()
  const canStop =
    row.status === "active" || row.status === "pending_verification"
  return (
    <>
      <RowGroup label={pendingApprovalAppName(name)}>
        <Row name={webhookState(row)} second={row.callback_url} />
        <p>{webhookNotice(row.scope)}</p>
        {canStop ? (
          <Row expanded={confirm} name="Stop" onClick={() => setConfirm(!confirm)}>
            {confirm ? (
              <form
                action={disableSubscriptionAction}
                className="rr-g-form"
                aria-label="Stop messages"
              >
                <input
                  name="subscription_id"
                  type="hidden"
                  value={row.subscription_id}
                />
                <input name="return_to" type="hidden" value={returnTo} />
                <Field help="Keep the reason short." id={`reason-${row.subscription_id}`} label="Reason (optional)">
                  <IcInput id={`reason-${row.subscription_id}`} name="reason" />
                </Field>
                <label className="rr-g-check">
                  <input
                    type="checkbox"
                    name="confirm_disable"
                    value="yes"
                    required
                  />
                  I understand this stops messages to this address. The app can turn
                  them back on.
                </label>
                <div className="rr-g-form__submit">
                  <PendingButton tone="filled" disabled={practice} type="submit" pendingLabel="Working…">
                    Stop
                  </PendingButton>
                  <Button tone="outlined" onClick={() => setConfirm(false)}>
                    Cancel
                  </Button>
                </div>
              </form>
            ) : null}
          </Row>
        ) : (
          <p className="rr-g-second">
            {row.status === "disabled_revoked"
              ? "Its access was removed. The app needs new access and a new webhook."
              : row.status === "deleted"
                ? "This webhook was deleted. The app needs to set up a new one."
                : row.status === "disabled_failure"
                  ? "Messages stopped after repeated delivery failures. Ask the app to check its webhook setup."
                  : "Messages are stopped. The app can turn them back on."}
          </p>
        )}
        {error ? (
          <div role="status">
            <p>This could not be stopped. Try again.</p>
            <SupportCopy kind="load_failed" />
          </div>
        ) : null}
      </RowGroup>
      <RowGroup label="Recent deliveries">
        {row.recent_attempts.length ? (
          row.recent_attempts.map(attempt => (
            <Row
              key={attempt.attempt_id}
              name={attempt.ok ? "Delivered" : <StateMark tone="attention">Delivery failed</StateMark>}
              time={personDateTime(attempt.attempted_at, dates.zone, dates.language)}
            >
              {!attempt.ok ? (
                <SupportCopy kind="action_failed" />
              ) : null}
            </Row>
          ))
        ) : (
          <EmptyRows note="No deliveries yet." />
        )}
      </RowGroup>
    </>
  )
}
