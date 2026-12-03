// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Finds record counts that stayed in "recounting after an update" for too long, so the maintenance sweep can log
 * them as a fault. The recount normally finishes within a few sweep ticks. A recount that is still pending long
 * after its mark means the repair is not completing, and the source page keeps telling the person the count is
 * being refreshed.
 *
 * "Pending" is the same fact the summary read uses (`recountPendingSince` in `connector-summary-read-model.ts`): the
 * row's `manifest_generation` is behind the connection's. The mark time (`recount_marked_at`) only gives the age;
 * a row with no mark and no computed time is aged from the connection's own `updated_at`, so it never hides. A
 * connection with no evidence row at all counts as pending too: the sweep writes that row within a few ticks, and
 * one still missing after the threshold is the same fault. No new words reach the person; this is for the
 * operator's log.
 */

import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

/**
 * The statement a manifest publication runs, before it advances the connection's generation, to mark the
 * connection's evidence stale. It keeps the earliest mark while the recount is already pending (the row's generation
 * is still behind the connection's), so a connector that republishes more often than the sweep recounts cannot keep
 * resetting the overdue clock. A row that is level, or has no mark yet, gets the new mark. The mark is not cleared
 * when the recount lands: "pending" is the generation gap, and the next publication stamps afresh.
 *
 * SQLite parameters: (markedAt, connectorId). PostgreSQL parameters: (connectorId, markedAt).
 */
const KEEP_EARLIEST_PENDING_MARK = `CASE
            WHEN recount_marked_at IS NOT NULL
             AND manifest_generation < (
               SELECT instance.manifest_generation FROM connector_instances AS instance
                WHERE instance.connector_instance_id = connector_summary_evidence.connector_instance_id)
            THEN recount_marked_at
            ELSE`;
export const MARK_RECOUNT_PENDING_SQLITE = `UPDATE connector_summary_evidence
          SET dirty = 1, state = 'stale', recount_marked_at = ${KEEP_EARLIEST_PENDING_MARK} ? END
        WHERE connector_id = ?`;
export const MARK_RECOUNT_PENDING_POSTGRES = `UPDATE connector_summary_evidence
          SET dirty = 1, state = 'stale', recount_marked_at = ${KEEP_EARLIEST_PENDING_MARK} $2 END
        WHERE connector_id = $1`;

/** How long a recount may stay pending before it counts as a fault. */
export const RECOUNT_OVERDUE_AFTER_MS = 30 * 60_000;

/**
 * Most overdue recounts one tick reads. If repair is broken for many sources at once, the sweep must not load and
 * log all of them: the oldest are reported first, and the rest come into view as those finish.
 */
export const RECOUNT_OVERDUE_MAX_ROWS = 100;

export interface OverdueRecount {
	readonly connectorId: string;
	readonly connectorInstanceId: string;
	/** When the recount was marked. */
	readonly markedAt: string;
}

interface OverdueRow {
	connector_id: string;
	connector_instance_id: string;
	marked_at: string;
}

/** Pending recounts marked before `now - thresholdMs`, oldest first, at most `limit`. */
export async function readOverdueRecounts(
	nowMs: number,
	thresholdMs: number = RECOUNT_OVERDUE_AFTER_MS,
	limit: number = RECOUNT_OVERDUE_MAX_ROWS,
): Promise<readonly OverdueRecount[]> {
	const cutoff = new Date(nowMs - thresholdMs).toISOString();
	let rows: readonly OverdueRow[];
	if (isPostgresStorageBackend()) {
		rows = (
			await postgresQuery<OverdueRow>(
				`SELECT instance.connector_id, instance.connector_instance_id,
                COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) AS marked_at
           FROM connector_instances AS instance
           LEFT JOIN connector_summary_evidence AS evidence
             ON evidence.connector_instance_id = instance.connector_instance_id
          WHERE (evidence.connector_instance_id IS NULL OR evidence.manifest_generation < instance.manifest_generation)
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) < $1
          ORDER BY marked_at ASC, instance.connector_instance_id ASC
          LIMIT $2`,
				[cutoff, limit],
			)
		).rows;
	} else {
		rows = getDb()
			.prepare(
				`SELECT instance.connector_id, instance.connector_instance_id,
                COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) AS marked_at
           FROM connector_instances AS instance
           LEFT JOIN connector_summary_evidence AS evidence
             ON evidence.connector_instance_id = instance.connector_instance_id
          WHERE (evidence.connector_instance_id IS NULL OR evidence.manifest_generation < instance.manifest_generation)
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) < ?
          ORDER BY marked_at ASC, instance.connector_instance_id ASC
          LIMIT ?`,
			)
			.all<OverdueRow>(cutoff, limit);
	}
	return rows.map((row) => ({
		connectorId: row.connector_id,
		connectorInstanceId: row.connector_instance_id,
		markedAt: row.marked_at,
	}));
}

/**
 * Remembers which overdue recounts it already reported, so a recount that stays pending is logged once and not on
 * every 60 s tick. The memory lives in this process only: after a restart a recount that is still pending is
 * reported once more. A recount that finishes and is later marked again can be reported again. A report that
 * throws is not remembered, so the next tick tries it again.
 */
export function createRecountOverdueReporter(options: {
	readonly read?: (nowMs: number) => Promise<readonly OverdueRecount[]>;
	readonly report: (overdue: OverdueRecount) => void;
}): { readonly run: (nowMs: number) => Promise<void> } {
	const read = options.read ?? ((nowMs: number) => readOverdueRecounts(nowMs));
	const reported = new Map<string, string>();
	return {
		async run(nowMs) {
			const overdue = await read(nowMs);
			const stillOverdue = new Set(
				overdue.map((entry) => entry.connectorInstanceId),
			);
			for (const id of reported.keys()) {
				if (!stillOverdue.has(id)) {
					reported.delete(id);
				}
			}
			for (const entry of overdue) {
				if (reported.get(entry.connectorInstanceId) === entry.markedAt) {
					continue;
				}
				options.report(entry);
				reported.set(entry.connectorInstanceId, entry.markedAt);
			}
		},
	};
}
