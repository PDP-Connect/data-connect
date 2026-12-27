// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A connection's state saved as the changes to it, in parts (`changes` of the device state route).
//
// The parts wait in reserved `connector_state` rows and change nothing until the last one is there. Then the
// operations of all of them apply in one transaction, against the state the sender read (`base_version`). The rows
// that wait (`$changes/<part>`) and the id of the last applied change (`$last_changes`) are not state: no read of
// the state returns them, and a reset of the positions removes them with the rest.

import { createHash } from "node:crypto";
import { applyStateOperations, StateOperationError, type StateChangesPart } from "@pdpp/collector-runtime/state-changes";
import { execOn, iterate, referenceQueries } from "../../lib/db.ts";
import { COLLECTION_SCOPE_STATE_KEY } from "../local-collection-scope.ts";
import { storableText } from "../../lib/storable-text.ts";
import { assertPostgresConnectionOwnerMayWrite, assertSqliteConnectionOwnerMayWrite } from "../connector-instance-admission.ts";
import { nowIso, zoneStoredUtcTimestamp } from "../utc-timestamp.ts";
import {
  advancePostgresCollectionRevisionInTransaction,
  advanceSqliteCollectionRevisionInTransaction,
} from "./collection-revision-store.ts";

const PART_PREFIX = "$changes/";
const LAST_KEY = "$last_changes";

/** The connection the route has authorized. The owner is part of every condition on its rows. */
export interface StateChangesConnection {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly ownerSubjectId: string;
}

export interface StateChangesAnswer {
  readonly applied: boolean;
  readonly state_version: string;
  readonly updated_at: string | null;
}

/** The state is no longer the one the changes were made from. Nothing of the change is kept. */
export class StateChangedError extends Error {
  readonly code = "state_changed";

  constructor() {
    super("The state changed since it was read. Read it again.");
    this.name = "StateChangedError";
  }
}

/** A committed answer: a refused change also removes its stored parts, so the transaction must not roll back. */
export type StateChangesOutcome = StateChangesAnswer | StateChangedError | StateOperationError;

interface StampRow {
  readonly collection_revision?: unknown;
  readonly stream: string;
  readonly updated_at: string;
}

interface HeadRow extends StampRow {
  readonly changes_id: string | null;
}

type State = Record<string, unknown>;

/** The store's own read and write of the connection's state, on the transaction of the change. */
export interface SqliteStateAccess {
  readonly read: () => State;
  readonly write: (streams: State, collectionRevision: number | null) => void;
}

export interface PostgresStateAccess {
  readonly read: () => Promise<State>;
  readonly write: (streams: State, collectionRevision: number | null) => Promise<void>;
}

/**
 * What identifies the state a reader saw: every row that is not reserved, with when and at which revision it was
 * written. The start date counts too: a place that was read under the earlier date must not stand under a new one.
 */
export function stateVersion(rows: readonly StampRow[]): string {
  const stamps = rows
    .filter((row) => !row.stream.startsWith("$") || row.stream === COLLECTION_SCOPE_STATE_KEY)
    .map((row) => [row.stream, row.updated_at, String(row.collection_revision ?? "")] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256")
    .update(stamps.length === 0 ? "" : JSON.stringify(stamps))
    .digest("hex");
}

function answer(heads: readonly HeadRow[], applied: boolean): StateChangesAnswer {
  const times = heads
    .filter((row) => !(row.stream.startsWith(PART_PREFIX) || row.stream === LAST_KEY))
    .map((row) => zoneStoredUtcTimestamp(row.updated_at))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return { applied, state_version: stateVersion(heads), updated_at: times.at(-1) ?? null };
}

/** What a part means, given the reserved rows that are there. */
function receive(heads: readonly HeadRow[], change: StateChangesPart) {
  const stored = heads.filter((row) => row.stream.startsWith(PART_PREFIX));
  const own = stored.filter((row) => row.changes_id === change.id).map((row) => row.stream);
  return {
    // The answer to the last part got lost, and it came again.
    alreadyApplied: heads.some((row) => row.stream === LAST_KEY && row.changes_id === change.id),
    complete: new Set([...own, `${PART_PREFIX}${change.part}`]).size === change.parts,
    otherChange: own.length < stored.length,
  };
}

interface Writes {
  readonly removed: readonly string[];
  readonly written: State;
}

/** The streams that the parts change, or why they are refused. */
function planWrites(
  heads: readonly HeadRow[],
  before: State,
  change: StateChangesPart,
  parts: readonly StateChangesPart[]
): Writes | StateChangedError | StateOperationError {
  if (parts.some((part) => part.parts !== change.parts || part.base_version !== change.base_version)) {
    return new StateOperationError("The parts of one state change disagree");
  }
  if (change.base_version !== stateVersion(heads)) {
    return new StateChangedError();
  }
  let after: State;
  try {
    after = applyStateOperations(
      before,
      [...parts].sort((a, b) => a.part - b.part).flatMap((part) => part.operations)
    );
  } catch (error) {
    if (error instanceof StateOperationError) {
      return error;
    }
    throw error;
  }
  return {
    removed: Object.keys(before).filter((stream) => !Object.hasOwn(after, stream)),
    // Every branch an operation went through is a new object.
    written: Object.fromEntries(Object.entries(after).filter(([stream, value]) => value !== before[stream])),
  };
}

const partRow = (change: StateChangesPart): State => ({ [`${PART_PREFIX}${change.part}`]: change });

export function applySqliteStateChanges(
  db: Parameters<typeof advanceSqliteCollectionRevisionInTransaction>[0] &
    Parameters<typeof assertSqliteConnectionOwnerMayWrite>[0] &
    Parameters<typeof execOn>[0],
  connection: StateChangesConnection,
  sent: StateChangesPart,
  state: SqliteStateAccess
): StateChangesOutcome {
  const change = storableText(sent);
  const { connectorId, connectorInstanceId, ownerSubjectId } = connection;
  const owned = [connectorId, connectorInstanceId, ownerSubjectId];
  const heads = () => [...iterate<HeadRow>(referenceQueries.recordsSyncStateIterateConnectorStateHeads, owned)];
  const removeParts = () => execOn(db, referenceQueries.recordsSyncStateDeleteConnectorStateChangeParts, owned);
  assertSqliteConnectionOwnerMayWrite(db, connectorInstanceId);
  const found = heads();
  const { alreadyApplied, complete, otherChange } = receive(found, change);
  if (alreadyApplied) {
    return answer(found, true);
  }
  if (otherChange) {
    removeParts();
  }
  const now = nowIso();
  if (change.parts > 1) {
    state.write(partRow(change), null);
    if (!complete) {
      return answer(heads(), false);
    }
  }
  const parts =
    change.parts > 1
      ? [...iterate<{ state_json: string }>(referenceQueries.recordsSyncStateIterateConnectorStateChangeParts, owned)].map(
          (row) => JSON.parse(row.state_json) as StateChangesPart
        )
      : [change];
  const writes = planWrites(found, state.read(), change, parts);
  removeParts();
  if (writes instanceof Error) {
    return writes;
  }
  if (writes.removed.length > 0 || Object.keys(writes.written).length > 0) {
    const advanced = advanceSqliteCollectionRevisionInTransaction(db, connectorInstanceId, {
      at: now,
      event: "state_commit",
    });
    state.write(writes.written, advanced?.revision ?? null);
    for (const stream of writes.removed) {
      execOn(db, referenceQueries.recordsSyncStateDeleteConnectorStateStream, [
        connectorId,
        connectorInstanceId,
        stream,
        ownerSubjectId,
      ]);
    }
  }
  state.write({ [LAST_KEY]: { id: change.id } }, null);
  return answer(heads(), true);
}

type PostgresClient = Parameters<typeof advancePostgresCollectionRevisionInTransaction>[0] &
  Parameters<typeof assertPostgresConnectionOwnerMayWrite>[0];

export async function applyPostgresStateChanges(
  client: PostgresClient,
  connection: StateChangesConnection,
  sent: StateChangesPart,
  state: PostgresStateAccess
): Promise<StateChangesOutcome> {
  const change = storableText(sent);
  const { connectorId, connectorInstanceId, ownerSubjectId } = connection;
  const owned = [connectorId, connectorInstanceId, ownerSubjectId];
  // FOR UPDATE: a reset that runs beside this either is seen here or waits and removes what this writes.
  const heads = async () =>
    (
      await client.query(
        `SELECT stream, updated_at, collection_revision::text AS collection_revision,
                CASE WHEN left(stream, 1) = '$' THEN state_json->>'id' END AS changes_id
           FROM connector_state
          WHERE connector_id = $1 AND connector_instance_id = $2
            AND EXISTS (SELECT 1 FROM connector_instances AS c
                         WHERE c.connector_instance_id = connector_state.connector_instance_id
                           AND c.owner_subject_id = $3)
            FOR UPDATE OF connector_state`,
        owned
      )
    ).rows as unknown as readonly HeadRow[];
  const removeParts = () =>
    client.query(
      `DELETE FROM connector_state
        WHERE connector_id = $1 AND connector_instance_id = $2 AND stream LIKE '$changes/%'
          AND EXISTS (SELECT 1 FROM connector_instances AS c
                       WHERE c.connector_instance_id = connector_state.connector_instance_id
                         AND c.owner_subject_id = $3)`,
      owned
    );
  await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
  // One change of a connection at a time, and none beside another write of its state.
  await client.query(
    `SELECT 1 FROM connector_instances
      WHERE connector_instance_id = $1 AND owner_subject_id = $2
        FOR UPDATE`,
    [connectorInstanceId, ownerSubjectId]
  );
  const found = await heads();
  const { alreadyApplied, complete, otherChange } = receive(found, change);
  if (alreadyApplied) {
    return answer(found, true);
  }
  if (otherChange) {
    await removeParts();
  }
  const now = nowIso();
  if (change.parts > 1) {
    await state.write(partRow(change), null);
    if (!complete) {
      return answer(await heads(), false);
    }
  }
  const parts =
    change.parts > 1
      ? (
          (
            await client.query(
              `SELECT state_json FROM connector_state
                WHERE connector_id = $1 AND connector_instance_id = $2 AND stream LIKE '$changes/%'
                  AND EXISTS (SELECT 1 FROM connector_instances AS c
                               WHERE c.connector_instance_id = connector_state.connector_instance_id
                                 AND c.owner_subject_id = $3)`,
              owned
            )
          ).rows
        ).map((row) => (row as { readonly state_json: StateChangesPart }).state_json)
      : [change];
  const writes = planWrites(found, await state.read(), change, parts);
  await removeParts();
  if (writes instanceof Error) {
    return writes;
  }
  if (writes.removed.length > 0 || Object.keys(writes.written).length > 0) {
    const advanced = await advancePostgresCollectionRevisionInTransaction(client, connectorInstanceId, {
      at: now,
      event: "state_commit",
    });
    await state.write(writes.written, advanced?.revision ?? null);
    for (const stream of writes.removed) {
      // biome-ignore lint/performance/noAwaitInLoops: writes are ordered on one transaction client.
      await client.query(
        `DELETE FROM connector_state
          WHERE connector_id = $1 AND connector_instance_id = $2 AND stream = $3
            AND EXISTS (SELECT 1 FROM connector_instances AS c
                         WHERE c.connector_instance_id = connector_state.connector_instance_id
                           AND c.owner_subject_id = $4)`,
        [connectorId, connectorInstanceId, stream, ownerSubjectId]
      );
    }
  }
  await state.write({ [LAST_KEY]: { id: change.id } }, null);
  return answer(await heads(), true);
}
