// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Owner-scoped choices for which connection/kind pairs appear on Today. */
import { getDb } from "../db.ts"
import { type PersonScope, requirePersonScope } from "../person-scope.ts"
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts"

export interface OwnerShowOnTodayPreference {
  readonly connectionId: string
  readonly stream: string
}

export interface OwnerShowOnTodayStore {
  listHidden(scope: PersonScope): Promise<OwnerShowOnTodayPreference[]>
  set(scope: PersonScope, connectionId: string, stream: string, show: boolean): Promise<void>
}

interface PreferenceRow {
  readonly connection_id: string
  readonly stream: string
}

export function createOwnerShowOnTodayStore(): OwnerShowOnTodayStore {
  if (isPostgresStorageBackend()) {
    return {
      async listHidden(scope: PersonScope) {
        const { personId } = requirePersonScope(scope)
        const result = await postgresQuery<PreferenceRow>(
          `SELECT connection_id, stream FROM owner_show_on_today_preferences
            WHERE owner_subject_id = $1 AND show_on_today = FALSE
            ORDER BY connection_id, stream`,
          [personId],
        )
        return result.rows.map(row => ({ connectionId: row.connection_id, stream: row.stream }))
      },
      async set(scope: PersonScope, connectionId, stream, show) {
        const { personId } = requirePersonScope(scope)
        await postgresQuery(
          `INSERT INTO owner_show_on_today_preferences(owner_subject_id, connection_id, stream, show_on_today)
           VALUES($1, $2, $3, $4)
           ON CONFLICT(owner_subject_id, connection_id, stream)
           DO UPDATE SET show_on_today = EXCLUDED.show_on_today`,
          [personId, connectionId, stream, show],
        )
      },
    }
  }

  return {
    async listHidden(scope: PersonScope) {
      const { personId } = requirePersonScope(scope)
      const rows = getDb().prepare(
        `SELECT connection_id, stream FROM owner_show_on_today_preferences
          WHERE owner_subject_id = ? AND show_on_today = 0
          ORDER BY connection_id, stream`,
      ).all<PreferenceRow>(personId)
      return rows.map(row => ({ connectionId: row.connection_id, stream: row.stream }))
    },
    async set(scope: PersonScope, connectionId, stream, show) {
      const { personId } = requirePersonScope(scope)
      getDb().prepare(
        `INSERT INTO owner_show_on_today_preferences(owner_subject_id, connection_id, stream, show_on_today)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(owner_subject_id, connection_id, stream)
         DO UPDATE SET show_on_today = excluded.show_on_today`,
      ).run(personId, connectionId, stream, show ? 1 : 0)
    },
  }
}
