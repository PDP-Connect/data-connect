// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The state oracle: after seeding, read what the console reads
 * (`GET /_ref/connectors`) and run the console's own status function on it,
 * so the manifest records which SourceStatusRow each connection is really in
 * (the code under test's own function, loaded from its checkout),
 * independent of the words on the page.
 */

import { join } from "node:path"
import type { APIRequestContext } from "playwright"
import type { RefConnectorSummary } from "../../apps/console/src/app/(console)/lib/ref-client.ts"

export async function observeRows(
  request: APIRequestContext,
  asUrl: string,
  connections: Record<string, string>,
  now: number,
  codeRoot: string
): Promise<Record<string, number | null>> {
  // The status function of the code under test (old code for calibration).
  const { sourceStatusWords } = await import(join(codeRoot, "apps/console/src/app/(console)/lib/source-status-words.ts"))
  const response = await request.get(`${asUrl}/_ref/connectors?limit=100`)
  const body = (await response.json().catch(() => ({}))) as { data?: RefConnectorSummary[] }
  const rows: Record<string, number | null> = {}
  for (const [as, id] of Object.entries(connections)) {
    const source = body.data?.find(item => item.connection_id === id)
    rows[as] = source ? sourceStatusWords(source, { now: new Date(now) }).row : null
  }
  if (process.env.SCENE_DEBUG) process.stderr.write(`observe: ${response.status()} ${JSON.stringify(body).slice(0, 1500)}\n`)
  return rows
}
