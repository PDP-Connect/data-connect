// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto"
import type { Page } from "playwright"
import { hashCanonicalJson } from "../../packages/collector-runtime/src/local-device-envelope.ts"
import { COLLECTOR_PROTOCOL_VERSION } from "../../reference-implementation/server/collector-protocol.ts"
import type { ScenePage } from "./scene-types.ts"
import { SceneError, type Stack } from "./stack.ts"

type PracticeRecords = NonNullable<ScenePage["enrollCollector"]>["records"]

/** Redeem the practice code via the normal device route. The code never reaches the screenshot or log. */
export async function enrollPracticeCollector(page: Page, stack: Stack, input: PracticeRecords, now: number): Promise<string> {
  const command = await page.getByTestId("program-command").textContent()
  const code = command?.match(/--code (\S+)/)?.[1]
  if (!code) throw new SceneError("scene", "Collector setup did not offer an enrollment code", "Select setup on this computer first")
  const headers = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION }
  const enrolled = await page.request.post(`${stack.asUrl}/_ref/device-exporters/enroll`, {
    headers,
    data: { enrollment_code: code },
  })
  if (enrolled.status() !== 201) throw new SceneError("scene", `Practice device enrollment returned ${enrolled.status()}`, "")
  const device = (await enrolled.json()) as { connector_id: string; connector_instance_id: string; device_id: string; device_token: string; source_instance_id: string }
  if (input?.length) {
    const records = input.map(({ stream, key, data }) => ({ data, emitted_at: new Date(now - 60_000).toISOString(), record_key: key, stream }))
    const uploaded = await page.request.post(`${stack.asUrl}/_ref/device-exporters/${encodeURIComponent(device.device_id)}/ingest-batches`, {
      headers: { ...headers, Authorization: `Bearer ${device.device_token}` },
      data: {
        batch_id: randomUUID(),
        batch_seq: 1,
        body_hash: hashCanonicalJson(records),
        connector_id: device.connector_id,
        device_id: device.device_id,
        records,
        source_instance_id: device.source_instance_id,
      },
    })
    if (uploaded.status() !== 201) throw new SceneError("scene", `Practice device upload returned ${uploaded.status()}`, "")
  }
  return device.connector_instance_id
}
