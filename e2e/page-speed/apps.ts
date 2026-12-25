// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Gives a filled, running server its apps. Each is registered, approved and reads through the server's own routes, so
 * its history is real; only the times are unlike life, since all the reads happen now.
 */

import type { APIRequestContext, BrowserContext } from "playwright"
import { BASE_URL, RS_URL } from "./server.ts"
import { APPS, CONNECTIONS, connectionId } from "./shape.ts"

/** Reads in progress at the same time, for all apps together. */
const READERS = 6

async function post(request: APIRequestContext, path: string, data: unknown): Promise<Record<string, unknown>> {
  const response = await request.post(`${BASE_URL}${path}`, { data, headers: { accept: "application/json", origin: BASE_URL } })
  if (!response.ok()) throw new Error(`${path} answered ${response.status()}: ${(await response.text()).slice(0, 300)}`)
  return await response.json() as Record<string, unknown>
}

/** `reads` tells how many reads the server already holds for an app; an app that has any is left as it is. */
export async function addApps(context: BrowserContext, reads: (name: string) => number): Promise<void> {
  for (const app of APPS) {
    if (reads(app.name) > 0) continue
    const place = CONNECTIONS.findIndex(connection => connection.name === app.connection)
    const client = await post(context.request, "/oauth/register", {
      client_name: app.name,
      grant_types: ["authorization_code"],
      redirect_uris: ["http://127.0.0.1:9/callback"],
      token_endpoint_auth_method: "none",
    })
    const pushed = await post(context.request, "/oauth/par", {
      authorization_details: [{
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: `https://registry.pdpp.dev/sources/${CONNECTIONS[place]?.connector}`, kind: "connector" },
        streams: [{ fields: ["*"], instance_ids: [connectionId(place)], name: app.stream }],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: client.client_id,
    })
    const review = await post(context.request, "/consent/review", { request_uri: pushed.request_uri })
    const approved = await post(context.request, "/consent/approve", {
      approval_review_revision: review.approval_review_revision,
      confirm_reviewed_decision: "1",
      request_uri: pushed.request_uri,
    })
    let left: number = app.reads
    const reader = async (): Promise<void> => {
      while (left > 0) {
        left -= 1
        const read = await fetch(`${RS_URL}/v1/streams/${app.stream}/records?limit=3`, { headers: { Authorization: `Bearer ${String(approved.token)}` } })
        if (!read.ok) throw new Error(`${app.name} could not read: ${read.status} ${(await read.text()).slice(0, 300)}`)
        await read.arrayBuffer()
      }
    }
    await Promise.all(Array.from({ length: READERS }, reader))
    console.log(`${app.name}: ${app.reads} reads`)
  }
}
