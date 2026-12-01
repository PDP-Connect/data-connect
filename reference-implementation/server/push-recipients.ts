// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { createSqliteConnectorInstanceStore } from "./stores/connector-instance-store.ts";
import { isPersonDisabled, sqlAll } from "./stores/people-store.ts";

type InstanceStore =
  | Pick<ReturnType<typeof createSqliteConnectorInstanceStore>, "get">
  | {
      get: (id: string) => Promise<{ ownerSubjectId: string } | null>;
    };

export async function resolvePushRecipients({
  connectorId,
  instanceId,
  store,
  log,
}: {
  connectorId: string;
  instanceId: string | null;
  store: InstanceStore;
  log: { warn?: (message: string) => void };
}): Promise<{ ownerSubjectId: string | null; recipients: string[] }> {
  const instance = instanceId ? await store.get(instanceId) : null;
  if (instance) {
    return {
      ownerSubjectId: instance.ownerSubjectId,
      recipients: (await isPersonDisabled(instance.ownerSubjectId)) ? [] : [instance.ownerSubjectId],
    };
  }
  const rows = await sqlAll<{ subject_id: string }>(
    `SELECT DISTINCT p.subject_id FROM people p
     JOIN connector_instances c ON c.owner_subject_id = p.subject_id
     WHERE p.removed_at IS NULL AND p.paused_at IS NULL
       AND c.connector_id = ? AND c.status IN ('active', 'paused')
     ORDER BY p.subject_id`,
    [connectorId]
  );
  const recipients = rows.map((row) => row.subject_id);
  if (!recipients.length) {
    log.warn?.(`[scheduler] push skipped for ${connectorId}: no active person has a connection`);
  }
  return { ownerSubjectId: null, recipients };
}
