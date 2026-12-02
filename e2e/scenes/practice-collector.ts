// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { Page } from "playwright"
import { hashCanonicalJson } from "../../packages/collector-runtime/src/local-device-envelope.ts"
import { COLLECTOR_PROTOCOL_VERSION } from "../../reference-implementation/server/collector-protocol.ts"
import type { ScenePage } from "./scene-types.ts"
import { SceneError, type Stack } from "./stack.ts"

type PracticeRecords = NonNullable<ScenePage["enrollCollector"]>["records"]

/** Redeem the practice code via the normal device route. The code never reaches the screenshot or log. */
export async function enrollPracticeCollector(page: Page, stack: Stack, input: PracticeRecords, now: number, waitForSyncTime = false): Promise<string> {
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText(value: string) {
          Object.defineProperty(window, "__sceneSetupCommand", { configurable: true, value })
          return Promise.resolve()
        },
      },
    })
  })
  await page.getByRole("button", { name: "Copy setup command" }).click()
  const command = await page.evaluate(() => {
    const value: string | undefined = Object.getOwnPropertyDescriptor(window, "__sceneSetupCommand")?.value
    Reflect.deleteProperty(window, "__sceneSetupCommand")
    Reflect.deleteProperty(navigator, "clipboard")
    return value
  })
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
  if (waitForSyncTime) {
    const path = `/_ref/connectors?connection=${encodeURIComponent(device.connector_instance_id)}`
    const deadline = Date.now() + 75_000
    while (true) {
      const summary = await page.request.get(`${stack.asUrl}${path}`)
      if (summary.ok() && (await summary.json()).data[0]?.last_device_sync_at) break
      if (Date.now() >= deadline) throw new SceneError("scene", "The collector sync time did not reach the source summary", "")
      await delay(1000)
    }
  }
  return device.connector_instance_id
}
