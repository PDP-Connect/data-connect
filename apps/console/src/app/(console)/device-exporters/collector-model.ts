// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { relativeTime } from "@pdpp/display/relative-time"
import type { PersonZone } from "../history/day-cut.ts"
import type { DeviceExporter } from "../lib/ref-client.ts"
import { classifyHeartbeatFreshness } from "./render.ts"
export function collectorGroups(devices: DeviceExporter[], now = Date.now()) {
  const groups = {
    fresh: { title: "Sending data", devices: [] as DeviceExporter[] },
    stale: { title: "Not heard from lately", devices: [] as DeviceExporter[] },
    never: { title: "Set up but never sent anything", devices: [] as DeviceExporter[] },
  }
  for (const device of devices) {
    if (device.status === "revoked") continue
    const freshness = classifyHeartbeatFreshness(device.last_heartbeat_at ?? device.last_ingest_at, device.stale, now)
    groups[freshness].devices.push(device)
  }
  return [groups.fresh, groups.stale, groups.never] as const
}
export function collectorTime(
  value: string | null | undefined,
  person: { language: string; zone: PersonZone },
  now = Date.now()
) {
  return relativeTime(value, { now, ...person })
}
export function buildCollectorPractice(state: string): DeviceExporter[] | null {
  if (state === "none") return []
  if (state !== "real") return null
  return Array.from({ length: 32 }, (_, index) => ({
    object: "device_exporter",
    device_id: `practice-${index}`,
    subject_id: "practice",
    display_name: `Computer ${index + 1}`,
    created_at: "2026-11-03T10:00:00Z",
    last_heartbeat_at:
      index < 9
        ? new Date(
            Date.now() - (index < 4 ? 5 * 60_000 : 9 * 86_400_000)
          ).toISOString()
        : null,
    status: index >= 26 ? "revoked" : "active",
    stale: index >= 4 && index < 9,
    source_instances: [],
  }))
}
