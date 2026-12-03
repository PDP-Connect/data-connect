// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Finds record counts that stayed in "recounting after an update" for too long, so the maintenance sweep can log
 * them as a fault. The recount normally finishes within a few sweep ticks. A recount that is still pending long
 * after its mark means the repair is not completing, and the source page keeps telling the person the count is
 * being refreshed.
 *
 * "Pending" is the same fact the summary read uses (`recountPendingSince` in `connector-summary-read-model.ts`): the
 * row's `manifest_generation` is behind the connection's. The mark time (`recount_marked_at`) only gives the age.
 * No new words reach the person; this is for the operator's log.
 */

import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

/** How long a recount may stay pending before it counts as a fault. */
export const RECOUNT_OVERDUE_AFTER_MS = 30 * 60_000;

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

/** Pending recounts marked before `now - thresholdMs`, oldest first. */
export async function readOverdueRecounts(
	nowMs: number,
	thresholdMs: number = RECOUNT_OVERDUE_AFTER_MS,
): Promise<readonly OverdueRecount[]> {
	const cutoff = new Date(nowMs - thresholdMs).toISOString();
	let rows: readonly OverdueRow[];
	if (isPostgresStorageBackend()) {
		rows = (
			await postgresQuery<OverdueRow>(
				`SELECT evidence.connector_id, evidence.connector_instance_id,
                COALESCE(evidence.recount_marked_at, evidence.computed_at) AS marked_at
           FROM connector_summary_evidence AS evidence
           JOIN connector_instances AS instance
             ON instance.connector_instance_id = evidence.connector_instance_id
          WHERE evidence.manifest_generation < instance.manifest_generation
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at) < $1
          ORDER BY marked_at ASC, evidence.connector_instance_id ASC`,
				[cutoff],
			)
		).rows;
	} else {
		rows = getDb()
			.prepare(
				`SELECT evidence.connector_id, evidence.connector_instance_id,
                COALESCE(evidence.recount_marked_at, evidence.computed_at) AS marked_at
           FROM connector_summary_evidence AS evidence
           JOIN connector_instances AS instance
             ON instance.connector_instance_id = evidence.connector_instance_id
          WHERE evidence.manifest_generation < instance.manifest_generation
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at) < ?
          ORDER BY marked_at ASC, evidence.connector_instance_id ASC`,
			)
			.all<OverdueRow>(cutoff);
	}
	return rows.map((row) => ({
		connectorId: row.connector_id,
		connectorInstanceId: row.connector_instance_id,
		markedAt: row.marked_at,
	}));
}

/**
 * Remembers which overdue recounts it already reported, so a recount that stays pending is logged once and not on
 * every 60 s tick. A recount that finishes and is later marked again can be reported again.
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
				reported.set(entry.connectorInstanceId, entry.markedAt);
				options.report(entry);
			}
		},
	};
}
