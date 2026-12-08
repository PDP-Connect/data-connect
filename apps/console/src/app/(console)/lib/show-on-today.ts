// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rethrowControlFlow } from "./control-flow.ts"
import { getOwnerToken, getRsInternalUrl } from "./owner-token.ts"
import { type OwnerRequestOptions, ownerRequestFields, ownerRequestHeaders } from "./owner-request.ts"
import { verifyDashboardSession } from "./verify-session.ts"

import type { HiddenTodayKind, TodayKindChoices } from "./today-choices.ts"

export type { HiddenTodayKind, TodayKindChoices } from "./today-choices.ts"

async function request(path: string, init: OwnerRequestOptions = {}): Promise<Response> {
  await verifyDashboardSession()
  const token = await getOwnerToken()
  return fetch(`${getRsInternalUrl()}${path}`, {
    ...ownerRequestFields(init),
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...ownerRequestHeaders(init.headers) },
  })
}

export async function listHiddenTodayKinds(): Promise<HiddenTodayKind[]> {
  const response = await request("/v1/owner/show-on-today")
  if (!response.ok) throw new Error(`Could not load Today preferences (${response.status}).`)
  const body = await response.json() as { data?: unknown }
  return Array.isArray(body.data) ? body.data as HiddenTodayKind[] : []
}

/** A failed read is reported as `unavailable`, never as an empty list that would show hidden kinds. */
export async function readTodayKindChoices(): Promise<TodayKindChoices> {
  try {
    return { hidden: await listHiddenTodayKinds(), state: "ready" };
  } catch (error) {
    rethrowControlFlow(error);
    return { state: "unavailable" };
  }
}

export async function setTodayKindVisible(connectionId: string, stream: string, show: boolean): Promise<void> {
  const response = await request("/v1/owner/show-on-today", {
    body: JSON.stringify({ connectionId, stream, show }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  })
  if (!response.ok) throw new Error(`Could not save Today preference (${response.status}).`)
}
