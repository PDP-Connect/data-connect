"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words"
import { relativeTime } from "@pdpp/display/relative-time"
import { recordsKept } from "@pdpp/display/standing-words"
import { usePersonDate } from "../history/person-date-context.tsx"
import { PendingButton } from "../components/pending-button.tsx";
import { ReenrollButton } from "./reenroll-button.tsx";
import Link from "next/link"
import { useState, useTransition } from "react"
import type { DeviceExporter } from "../lib/ref-client.ts"
import { connectionDisplayName } from "../lib/connection-display-name.ts"
import { revokeDeviceExporterAction } from "./actions.ts"
import { collectorGroups } from "./collector-model.ts"
import { EmptyRows, Row, RowGroup } from "../components/row.tsx"
import { Button } from "../components/button.tsx";
export function CollectorList({
  devices,
  now: requestTime,
  practice = false,
  collectorConnectorIds = [],
  referenceBaseUrl,
  removeUnusedAction,
  add,
}: {
  /** The list's add row ("+ Set up a collector"), after the empty line or the first group's rows. */
  add?: React.ReactNode
  devices: DeviceExporter[]
  now?: number
  practice?: boolean
  collectorConnectorIds?: readonly string[]
  referenceBaseUrl?: string
  removeUnusedAction?: (deviceIds: string[]) => Promise<string[]>
}) {
  const [removing, setRemoving] = useState<string | null>(null)
  const dates = usePersonDate()
  const [mountedAt] = useState(() => requestTime ?? Date.now())
  const now = requestTime ?? mountedAt
  const [sending, stale, unused] = collectorGroups(devices, now)
  const activeGroups = [sending, stale]
  const firstGroup = activeGroups.find(group => group.devices.length)
  return (
    <>
      {activeGroups.map((group, index) =>
        group.devices.length ? (
          <RowGroup key={group.title} label={`${group.title} · ${formatCount(group.devices.length, dates.language)}`}>
            {group.devices.map(device => (
              <Row
                action={
                  <Button tone="outlined" onClick={() => setRemoving(device.device_id)}>
                    Remove
                  </Button>
                }
                key={device.device_id}
                label="collector"
                name={device.display_name || "Your device"}
                second={`Last heard from ${relativeTime(device.last_heartbeat_at ?? device.last_ingest_at, { ...dates, now })}`}
              >
                <div className="rr-g-stack">
                  <div className="rr-g-buttons">
                    {device.source_instances.map(source =>
                      source.connector_instance_id ? (
                        <Link
                          className="underline"
                          href={`/sources/${encodeURIComponent(source.connector_instance_id)}`}
                          key={source.source_instance_id}
                        >
                          {connectionDisplayName(
                            source.display_name,
                            null,
                            source.connector_id
                          )}
                        </Link>
                      ) : (
                        <span key={source.source_instance_id}>
                          Data source not linked yet
                        </span>
                      )
                    )}
                  </div>
                  {index > 0 && referenceBaseUrl && device.source_instances.some((source) => collectorConnectorIds.includes(source.connector_id)) ? (() => {
                    const source = device.source_instances.find((source) => collectorConnectorIds.includes(source.connector_id))!;
                    return <ReenrollButton connectorId={source.connector_id} localBindingName={source.local_binding_name} referenceBaseUrl={referenceBaseUrl} />;
                  })() : null}
                  {removing === device.device_id ? (
                    <div
                      role="alertdialog"
                      aria-label={`Remove ${device.display_name || "device"}`}
                      className="rr-g-stack"
                    >
                      <p>
                        This stops this device from sending data to DataConnect.
                        {recordsKept(dates.language)}
                      </p>
                      <div className="rr-g-buttons">
                        <form action={revokeDeviceExporterAction}>
                          <input
                            name="device_id"
                            type="hidden"
                            value={device.device_id}
                          />
                          <input
                            name="confirm_revoke"
                            type="hidden"
                            value="yes"
                          />
                          <PendingButton tone="danger" disabled={practice} type="submit" pendingLabel="Removing…">
                            Remove
                          </PendingButton>
                        </form>
                        <Button tone="outlined"
                          onClick={() => setRemoving(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </Row>
            ))}
            {group === firstGroup ? add : null}
          </RowGroup>
        ) : null
      )}
      {!firstGroup && !unused.devices.length ? (
        <RowGroup label="Collectors"><EmptyRows note="No collectors yet." />{add}</RowGroup>
      ) : null}
      <UnusedSetups devices={unused.devices} removeUnusedAction={removeUnusedAction} add={!firstGroup ? add : null} />
    </>
  )
}


function UnusedSetups({
  devices,
  removeUnusedAction,
  add,
}: {
  devices: DeviceExporter[]
  removeUnusedAction?: (deviceIds: string[]) => Promise<string[]>
  add?: React.ReactNode
}) {
  const { language } = usePersonDate()
  const [confirming, setConfirming] = useState(false)
  const [failed, setFailed] = useState<string[]>([])
  const [pending, startTransition] = useTransition()
  if (!devices.length && !failed.length) return null
  return (
    <RowGroup label="Collectors">
      {devices.length ? (
        <Row
          name={countWords(devices.length, { one: "set-up was never finished", other: "set-ups were never finished" }, language)}
          action={<Button tone="outlined" disabled={pending} onClick={() => setConfirming(true)}>Remove all</Button>}
        >
          {confirming ? (
            <div role="alertdialog" aria-label="Remove unfinished set-ups" className="rr-g-stack">
              <p>Remove all unfinished set-ups?</p>
              <div className="rr-g-buttons">
                <Button tone="danger" disabled={pending || !removeUnusedAction} onClick={() => {
                  if (!removeUnusedAction) return
                  const names = new Map(devices.map((device) => [device.device_id, device.display_name || device.device_id]))
                  setFailed([])
                  startTransition(async () => {
                    try {
                      const failures = await removeUnusedAction([...names.keys()])
                      setFailed(failures.map((id) => names.get(id) ?? id))
                    } catch {
                      setFailed([...names.values()])
                    }
                    setConfirming(false)
                  })
                }}>
                  {pending ? "Removing…" : "Remove all"}
                </Button>
                <Button tone="outlined" disabled={pending} onClick={() => setConfirming(false)}>Cancel</Button>
              </div>
            </div>
          ) : null}
        </Row>
      ) : null}
      {failed.length ? <p role="alert">Could not confirm removal of {joinList(failed, language)}.</p> : null}
      {add}
    </RowGroup>
  )
}
