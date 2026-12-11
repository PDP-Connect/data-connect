// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Owner-scoped choices for which connection/kind pairs appear on Today. */
import { getDb } from "../db.ts"
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts"

export interface OwnerShowOnTodayPreference {
  readonly connectionId: string
  readonly stream: string
}

export interface OwnerShowOnTodayStore {
  listHidden(ownerSubjectId: string): Promise<OwnerShowOnTodayPreference[]>
  set(ownerSubjectId: string, connectionId: string, stream: string, show: boolean): Promise<void>
}

interface PreferenceRow {
  readonly connection_id: string
  readonly stream: string
}

export function createOwnerShowOnTodayStore(): OwnerShowOnTodayStore {
  if (isPostgresStorageBackend()) {
    return {
      async listHidden(ownerSubjectId) {
        const result = await postgresQuery<PreferenceRow>(
          `SELECT connection_id, stream FROM owner_show_on_today_preferences
            WHERE owner_subject_id = $1 AND show_on_today = FALSE
            ORDER BY connection_id, stream`,
          [ownerSubjectId],
        )
        return result.rows.map(row => ({ connectionId: row.connection_id, stream: row.stream }))
      },
      async set(ownerSubjectId, connectionId, stream, show) {
        await postgresQuery(
          `INSERT INTO owner_show_on_today_preferences(owner_subject_id, connection_id, stream, show_on_today)
           VALUES($1, $2, $3, $4)
           ON CONFLICT(owner_subject_id, connection_id, stream)
           DO UPDATE SET show_on_today = EXCLUDED.show_on_today`,
          [ownerSubjectId, connectionId, stream, show],
        )
      },
    }
  }

  return {
    async listHidden(ownerSubjectId) {
      const rows = getDb().prepare(
        `SELECT connection_id, stream FROM owner_show_on_today_preferences
          WHERE owner_subject_id = ? AND show_on_today = 0
          ORDER BY connection_id, stream`,
      ).all<PreferenceRow>(ownerSubjectId)
      return rows.map(row => ({ connectionId: row.connection_id, stream: row.stream }))
    },
    async set(ownerSubjectId, connectionId, stream, show) {
      getDb().prepare(
        `INSERT INTO owner_show_on_today_preferences(owner_subject_id, connection_id, stream, show_on_today)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(owner_subject_id, connection_id, stream)
         DO UPDATE SET show_on_today = excluded.show_on_today`,
      ).run(ownerSubjectId, connectionId, stream, show ? 1 : 0)
    },
  }
}
