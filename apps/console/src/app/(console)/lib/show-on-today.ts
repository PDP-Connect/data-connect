// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getOwnerToken, getRsInternalUrl } from "./owner-token.ts"
import { verifyDashboardSession } from "./verify-session.ts"

export interface HiddenTodayKind { connectionId: string; stream: string }

async function request(path: string, init?: RequestInit): Promise<Response> {
  await verifyDashboardSession()
  const token = await getOwnerToken()
  return fetch(`${getRsInternalUrl()}${path}`, {
    ...init,
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
  })
}

export async function listHiddenTodayKinds(): Promise<HiddenTodayKind[]> {
  const response = await request("/v1/owner/show-on-today")
  if (!response.ok) throw new Error(`Could not load Today preferences (${response.status}).`)
  const body = await response.json() as { data?: unknown }
  return Array.isArray(body.data) ? body.data as HiddenTodayKind[] : []
}

export async function setTodayKindVisible(connectionId: string, stream: string, show: boolean): Promise<void> {
  const response = await request("/v1/owner/show-on-today", {
    body: JSON.stringify({ connectionId, stream, show }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  })
  if (!response.ok) throw new Error(`Could not save Today preference (${response.status}).`)
}
