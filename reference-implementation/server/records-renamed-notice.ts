// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tells the owner that an update changed how a source names its records, so records they deleted may come back: a
 * delete is kept by the record's ID, and the record returns under a new one. The notice is a stored attention record
 * that asks nothing of the owner, so it changes no status and holds back no sync. One is written per connection and
 * numbering, and only when the connection has a record the owner deleted.
 */

import { type AttentionRecord, createAttention } from "../runtime/attention.ts";
import { getConnectorManifest } from "./auth.ts";
import {
	canonicalConnectorKey,
	canonicalConnectorKeyFromManifest,
} from "./connector-key.ts";
import { listRecordIdentityGenerationsByConnector } from "./records.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import { countOwnerDeletedRecords } from "./stores/record-erasure-store.ts";

const REASON_CODE = "records_renamed";
/** How long the connection's page shows it. Nothing else ends it. */
const SHOWN_FOR_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Read a manifest's own declared `capabilities.record_identity.generation`
 * — an integer a connector AUTHOR bumps when their record_key derivation
 * changes in a way that breaks idempotency against previously-emitted
 * records (see B2 in the manual-upload-large-artifact task report for a
 * worked example). Absent/malformed resolves to 0, matching a legacy
 * manifest that never declared this field.
 *
 * RI holds NO knowledge of what a "record-identity-generation transition"
 * means for any specific connector; this function only extracts a plain
 * integer from a manifest object. All connector-specific semantics
 * (chatId schemes, content-hash message ids, whatever a future connector
 * invents) live entirely in that connector's own manifest + code, never
 * in RI.
 */
export function declaredRecordIdentityGeneration(manifest: unknown): number {
	const capabilitiesRaw = (manifest as { capabilities?: unknown } | null)?.capabilities;
	if (!capabilitiesRaw || typeof capabilitiesRaw !== "object" || Array.isArray(capabilitiesRaw)) {
		return 0;
	}
	const recordIdentityRaw = (capabilitiesRaw as { record_identity?: unknown }).record_identity;
	if (!recordIdentityRaw || typeof recordIdentityRaw !== "object" || Array.isArray(recordIdentityRaw)) {
		return 0;
	}
	const generationRaw = (recordIdentityRaw as { generation?: unknown }).generation;
	return typeof generationRaw === "number" && Number.isInteger(generationRaw) && generationRaw >= 0 ? generationRaw : 0;
}

/**
 * For an update installed in the app, before it is registered. Such an update clears no records, so a connection keeps
 * its old records and its old generation; the next import brings the new names. Only the update that raises the
 * generation gives the notice, not each later one.
 */
export async function noticeRecordsRenamedByInstall(
	manifest: Record<string, unknown>,
): Promise<void> {
	const generation = declaredRecordIdentityGeneration(manifest);
	const connectorId = canonicalConnectorKeyFromManifest(manifest);
	if (generation === 0 || connectorId === null) {
		return;
	}
	// A stored manifest that no longer validates cannot be read; it counts as the first numbering.
	const stored = await getConnectorManifest(connectorId).catch(() => null);
	if (declaredRecordIdentityGeneration(stored) >= generation) {
		return;
	}
	for (const connection of await listRecordIdentityGenerationsByConnector(
		connectorId,
	)) {
		if (connection.generation < generation) {
			await noticeRenamedRecords({
				connectorId,
				connectorInstanceId: connection.connectorInstanceId,
				generation,
			});
		}
	}
}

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
