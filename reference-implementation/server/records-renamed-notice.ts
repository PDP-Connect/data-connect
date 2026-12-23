// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tells the owner that an update changed how a source names its records, so records they deleted may come back: a
 * delete is kept by the record's ID, and the record returns under a new one. The notice is a stored attention record
 * that asks nothing of the owner, so it changes no status and holds back no sync. One is written per connection and
 * numbering, and only when the connection has a record the owner deleted.
 */

import { type AttentionRecord, createAttention } from "../runtime/attention.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import { countOwnerDeletedRecords } from "./stores/record-erasure-store.ts";

const REASON_CODE = "records_renamed";
/** How long the connection's page shows it. Nothing else ends it. */
const SHOWN_FOR_MS = 90 * 24 * 60 * 60 * 1000;

export async function noticeRenamedRecords({
	connectorId,
	connectorInstanceId,
	generation,
	now = new Date(),
}: {
	connectorId: string;
	connectorInstanceId: string;
	generation: number;
	now?: Date;
}): Promise<void> {
	const deletedRecords = await countOwnerDeletedRecords(connectorInstanceId);
	if (deletedRecords === 0) {
		return;
	}
	// A published manifest names itself by the registry's URL; the connection, and every reader, has the short key.
	const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
	const record = createAttention({
		connection_id: connectorInstanceId,
		dedupe_key: `${connectorKey}:${connectorInstanceId}:${REASON_CODE}:${generation}`,
		expires_at: new Date(now.getTime() + SHOWN_FOR_MS).toISOString(),
		id: `att_${REASON_CODE}_${connectorInstanceId}_${generation}`,
		metadata: { deleted_record_count: deletedRecords },
		now: now.toISOString(),
		owner_action: "none",
		// `running` with no action is refused as not being attention; neither value here asks anything of the owner.
		progress_posture: "waiting_retry",
		reason_code: REASON_CODE,
		response_contract: "none",
	});
	await getDefaultConnectorAttentionStore().upsertAttention({
		connectorId: connectorKey,
		connectorInstanceId,
		record,
	});
}

/** The notice among a connection's open attention records, newest first, as the connection summary serves it. */
export function recordsRenamedNotice(
	records: readonly AttentionRecord[],
): { deleted_record_count: number } | null {
	const count = records.find((record) => record.reason_code === REASON_CODE)
		?.metadata.deleted_record_count;
	return typeof count === "number" ? { deleted_record_count: count } : null;
}
