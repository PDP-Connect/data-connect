// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectionSetupStatus } from "../../../lib/ref-client.ts";
import { ConnectionDangerZone } from "../../../sources/[connector]/connection-danger-zone.tsx";

/**
 * A source still being set up has no page of its own: its address leads here. So this page holds its delete, and a
 * sync that is waiting or running is stopped by the same press.
 */
export function DeleteUnfinishedSetup({ status, name, serviceName, holdsRecords }: {
  status: ConnectionSetupStatus;
  name: string;
  serviceName: string;
  holdsRecords: boolean;
}) {
  if (status.status !== "draft") return null;
  return (
    <ConnectionDangerZone
      section="remove"
      activeRunId={status.running ? (status.run?.run_id ?? null) : null}
      connectionId={status.connection_id}
      credentialKind={status.credential.credential_kind}
      displayName={name}
      serviceName={serviceName}
      inactive
      neverConnected={!holdsRecords}
    />
  );
}
