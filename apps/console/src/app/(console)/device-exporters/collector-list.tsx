"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PendingButton } from "../components/pending-button.tsx";
import { ReenrollButton } from "./reenroll-button.tsx";
import Link from "next/link"
import { useState } from "react"
import type { DeviceExporter } from "../lib/ref-client.ts"
import { connectionDisplayName } from "../lib/connection-display-name.ts"
import { revokeDeviceExporterAction } from "./actions.ts"
import { collectorGroups, collectorTime } from "./collector-model.ts"
import { EmptyRows, Row, RowGroup } from "../components/row.tsx"
import { Button } from "../components/button.tsx";
export function CollectorList({
  devices,
  practice = false,
  collectorConnectorIds = [],
  referenceBaseUrl,
  add,
}: {
  /** The list's add row ("+ Set up a collector"), after the empty line or the first group's rows. */
  add?: React.ReactNode
  devices: DeviceExporter[]
  practice?: boolean
  collectorConnectorIds?: readonly string[]
  referenceBaseUrl?: string
}) {
  const [showAll, setShowAll] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const groups = collectorGroups(devices)
  if (groups.every(group => group.devices.length === 0))
    return (
      <RowGroup label="Collectors">
        <EmptyRows note="No collectors yet." />
        {add}
      </RowGroup>
    )
  return (
    <>
      {groups.map((group, index) =>
        group.devices.length ? (
          <RowGroup key={group.title} label={`${group.title} · ${group.devices.length}`}>
            {(index === 2 && !showAll
              ? group.devices.slice(0, 5)
              : group.devices
            ).map(device => (
              <Row
                action={
                  <Button tone="outlined" onClick={() => setRemoving(device.device_id)}>
                    Remove
                  </Button>
                }
                key={device.device_id}
                label="collector"
                name={device.display_name || "Your device"}
                second={
                  index === 2
                    ? `Set up on ${new Date(device.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}.`
                    : `Last heard from ${collectorTime(device.last_heartbeat_at)}`
                }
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
                        Your saved records stay.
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
            {index === 2 && group.devices.length > 5 && !showAll ? (
              <Row name={`Show all ${group.devices.length}`} onClick={() => setShowAll(true)} />
            ) : null}
            {group === groups.find(candidate => candidate.devices.length) ? add : null}
          </RowGroup>
        ) : null
      )}
    </>
  )
}
