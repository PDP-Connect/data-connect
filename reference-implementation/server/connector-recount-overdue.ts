// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Finds record counts that stayed in "recounting after an update" for too long, so the maintenance sweep can log
 * them as a fault. The recount normally finishes within a few sweep ticks. A recount that is still pending long
 * after its mark means the repair is not completing, and the source page keeps telling the person the count is
 * being refreshed.
 *
 * "Pending" is the same fact the summary read uses (`recountPendingSince` in `connector-summary-read-model.ts`) and the
 * post-update repair plan uses (`evidence-generation-lag.ts`, one definition): the
 * row's `manifest_generation` is behind the connection's. The mark time (`recount_marked_at`) only gives the age;
 * a row with no mark and no computed time is aged from the connection's own `updated_at`, so it never hides. A
 * connection with no evidence row at all counts as pending too: the sweep writes that row within a few ticks, and
 * one still missing after the threshold is the same fault. No new words reach the person; this is for the
 * operator's log.
 */

import { getDb } from "./db.ts";
import { EVIDENCE_LAGS_SQL } from "./evidence-generation-lag.ts";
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

/**
 * Pending recounts marked before `now - thresholdMs`, oldest first, at most `limit`. With `after`, only the rows that
 * sort strictly after that row (mark time, then connection id), so a caller can walk a population larger than one page.
 */
export async function readOverdueRecounts(
	nowMs: number,
	thresholdMs: number = RECOUNT_OVERDUE_AFTER_MS,
	limit: number = RECOUNT_OVERDUE_MAX_ROWS,
	after: Pick<OverdueRecount, "connectorInstanceId" | "markedAt"> | null = null,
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
          WHERE ${EVIDENCE_LAGS_SQL}
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) < $1${
							after
								? ` AND (COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at), instance.connector_instance_id) > ($3, $4)`
								: ""
						}
          ORDER BY marked_at ASC, instance.connector_instance_id ASC
          LIMIT $2`,
				after
					? [cutoff, limit, after.markedAt, after.connectorInstanceId]
					: [cutoff, limit],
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
          WHERE ${EVIDENCE_LAGS_SQL}
            AND COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at) < ?${
							after
								? ` AND (COALESCE(evidence.recount_marked_at, evidence.computed_at, instance.updated_at), instance.connector_instance_id) > (?, ?)`
								: ""
						}
          ORDER BY marked_at ASC, instance.connector_instance_id ASC
          LIMIT ?`,
			)
			.all<OverdueRow>(
				...(after
					? [cutoff, after.markedAt, after.connectorInstanceId, limit]
					: [cutoff, limit]),
			);
	}
	return rows.map((row) => ({
		connectorId: row.connector_id,
		connectorInstanceId: row.connector_instance_id,
		markedAt: row.marked_at,
	}));
}

/** The sink and observer are synchronous. A promise would be dropped unawaited, so a rejection could not fail the row. */
function rejectThenable(result: unknown, name: string): void {
	if (result && typeof (result as { then?: unknown }).then === "function") {
		// Silence the dropped promise so its own rejection is not reported as unhandled.
		void Promise.resolve(result).catch(() => undefined);
		throw new TypeError(`${name} must be synchronous: it returned a promise`);
	}
}

/**
 * Walks the overdue recounts a page a tick and logs each once, so a population larger than one page is reported in
 * full: a page that never finishes cannot hide the rows behind it. The walk is a cursor over the read's own order
 * (oldest mark first); at the end of the list it starts over, and only then forgets rows that are no longer overdue.
 * What it already reported lives in this process only: after a restart a recount that is still pending is reported
 * once more. A recount that finishes and is later marked again can be reported again. A report that throws is
 * handed to `onReportError` and the walk goes on past it, so a failing sink cannot stall the rows behind that one; the
 * row is not remembered as reported and is tried again on the next walk.
 */
export function createRecountOverdueReporter(options: {
	/** Rows per tick; defaults to `RECOUNT_OVERDUE_MAX_ROWS`. */
	readonly limit?: number;
	readonly read?: (
		nowMs: number,
		limit: number,
		after: OverdueRecount | null,
	) => Promise<readonly OverdueRecount[]>;
	/** Synchronous: a returned promise is rejected at run time (the row counts as a failed report), never awaited. */
	readonly report: (overdue: OverdueRecount) => void;
	/** Told when `report` throws for a row; the walk goes on past it. Defaults to dropping the error. */
	readonly onReportError?: (overdue: OverdueRecount, err: unknown) => void;
}): { readonly run: (nowMs: number) => Promise<void> } {
	const limit = options.limit ?? RECOUNT_OVERDUE_MAX_ROWS;
	const read =
		options.read ??
		((nowMs: number, pageLimit: number, after: OverdueRecount | null) =>
			readOverdueRecounts(nowMs, RECOUNT_OVERDUE_AFTER_MS, pageLimit, after));
	const reported = new Map<string, string>();
	let cursor: OverdueRecount | null = null;
	// Ids of the overdue rows read so far in this walk. Kept from page to page (so the wrap can tell which reported
	// rows are no longer overdue) and cleared at the wrap. A walk ends at its first short page, so this assumes the overdue
	// list is not growing faster than a page a tick; under that load a walk may not wrap and the set grows with the ids
	// it has seen. That is accepted: a list that long is already the fault the log exists to show.
	const seenThisWalk = new Set<string>();
	return {
		async run(nowMs) {
			const page = await read(nowMs, limit, cursor);
			for (const entry of page) {
				seenThisWalk.add(entry.connectorInstanceId);
				if (reported.get(entry.connectorInstanceId) === entry.markedAt) {
					continue;
				}
				try {
					rejectThenable(options.report(entry), "report");
					reported.set(entry.connectorInstanceId, entry.markedAt);
				} catch (err) {
					// The sink failing for one row must not pin the cursor: the walk goes on past it. The row is not
					// remembered as reported, so the next walk tries it again.
					// The observer is isolated too: in the server both callbacks use the same logger, which may be the
					// thing that is failing, so the cursor must still advance when both throw.
					try {
						rejectThenable(
							options.onReportError?.(entry, err),
							"onReportError",
						);
					} catch {
						// nothing else can be told; the row stays unreported and the next walk tries it again
					}
				}
			}
			const last = page.at(-1);
			if (page.length < limit || !last) {
				// End of the list: forget what is no longer overdue, and start the next walk from the oldest.
				for (const id of reported.keys()) {
					if (!seenThisWalk.has(id)) {
						reported.delete(id);
					}
				}
				cursor = null;
				seenThisWalk.clear();
				return;
			}
			cursor = last;
		},
	};
}
