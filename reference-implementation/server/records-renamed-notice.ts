// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An update that changes how a source names its records clears nothing. The connection keeps its earlier records, and
 * the date of the change (`records_renamed_at`) tells them from later ones. The owner is told that importing the same
 * data again adds a second copy, and how many records they deleted may return: a delete is kept by the record's ID,
 * and the record returns under a new one. The notice is a stored attention record that asks nothing of the owner, so it
 * changes no status and holds back no sync. One is kept per connection and numbering.
 */

import { type AttentionRecord, createAttention } from "../runtime/attention.ts";
import { getConnectorManifest } from "./auth.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { systemScope } from "./person-scope.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import {
	countOwnerDeletedEarlierRecords,
	getRenamedConnection,
	hasEarlierRecord,
	isEarlierRecord,
	listConnectedConnectorIds,
	listRenamedConnections,
	type RenamedConnection,
	stampRecordsRenamed,
} from "./stores/records-renamed-store.ts";

const REASON_CODE = "records_renamed";
/** How long the connection's page shows it, from the rename or the last delete of an earlier record. */
const SHOWN_FOR_MS = 90 * 24 * 60 * 60 * 1000;

// A connector update renames the records of every connection it has, whoever owns it.
const SCOPE = systemScope("date the records a connector update renamed");

type Log = (message: string) => void;

const logWarning: Log = (message) => console.warn(message);

function failure(what: string, err: unknown): string {
	return `[records-renamed] ${what}: ${err instanceof Error ? err.message : String(err)}`;
}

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

const noticeId = ({ connectorInstanceId, generation }: RenamedConnection): string =>
	`att_${REASON_CODE}_${connectorInstanceId}_${generation}`;

async function writeNotice(
	connectorKey: string,
	connection: RenamedConnection,
	deletedRecords: number,
	expiresAt?: string,
): Promise<void> {
	const { connectorInstanceId, generation } = connection;
	const now = new Date();
	const record = createAttention({
		connection_id: connectorInstanceId,
		dedupe_key: `${connectorKey}:${connectorInstanceId}:${REASON_CODE}:${generation}`,
		expires_at: expiresAt ?? new Date(now.getTime() + SHOWN_FOR_MS).toISOString(),
		id: noticeId(connection),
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

/** Write the notice a renamed connection lacks, or set right its count. Its end date stays as it was. */
async function bringNotice(connectorKey: string, connection: RenamedConnection): Promise<void> {
	const stored = await getDefaultConnectorAttentionStore().getAttentionById(noticeId(connection));
	if (!(stored || (await hasEarlierRecord(SCOPE, connection)))) {
		return;
	}
	const deletedRecords = await countOwnerDeletedEarlierRecords(SCOPE, connection);
	if (stored?.metadata.deleted_record_count === deletedRecords) {
		return;
	}
	await writeNotice(connectorKey, connection, deletedRecords, stored?.expires_at ?? undefined);
}

/**
 * Bring one connector's connections up to the numbering of its stored manifest, and bring the notices. Runs after an
 * in-app registration, at start-up and at an owner's delete, so whatever one of them could not finish the next one
 * does. It never throws: the update or delete it follows has already happened.
 */
export async function markRenamedRecords(connectorId: string, log: Log = logWarning): Promise<void> {
	// A published manifest names itself by the registry's URL; the connection, and every reader, has the short key.
	const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
	try {
		// A stored manifest that no longer validates cannot be read; it counts as the first numbering.
		const generation = declaredRecordIdentityGeneration(await getConnectorManifest(connectorKey).catch(() => null));
		if (generation === 0) {
			return;
		}
		await stampRecordsRenamed(SCOPE, connectorKey, generation, new Date().toISOString());
		for (const connection of await listRenamedConnections(SCOPE, connectorKey)) {
			await bringNotice(connectorKey, connection).catch((err: unknown) =>
				log(failure(`no notice for ${connection.connectorInstanceId}`, err)),
			);
		}
	} catch (err) {
		log(failure(`could not mark the records of ${connectorKey}`, err));
	}
}

/** Every connector with a connection, for start-up. */
export async function markAllRenamedRecords(log: Log = logWarning): Promise<void> {
	try {
		for (const connectorId of await listConnectedConnectorIds(SCOPE)) {
			await markRenamedRecords(connectorId, log);
		}
	} catch (err) {
		log(failure("could not list the connections", err));
	}
}

/**
 * After an owner deleted one record: whether it is from before an update renamed the source's records, so the next
 * import may bring it back. If so, the notice counts it.
 */
export async function noteOwnerDelete(
	{
		connectorId,
		connectorInstanceId,
		stream,
		recordKey,
	}: { connectorId: string; connectorInstanceId: string; stream: string; recordKey: string },
	log: Log = logWarning,
): Promise<boolean> {
	await markRenamedRecords(connectorId, log);
	try {
		const connection = await getRenamedConnection(SCOPE, connectorInstanceId);
		if (!(connection && (await isEarlierRecord(SCOPE, connection, stream, recordKey)))) {
			return false;
		}
		await countOwnerDeletedEarlierRecords(SCOPE, connection)
			.then((count) => writeNotice(canonicalConnectorKey(connectorId) ?? connectorId, connection, count))
			.catch((err: unknown) => log(failure(`no notice for ${connectorInstanceId}`, err)));
		return true;
	} catch (err) {
		log(failure(`could not tell whether a deleted record of ${connectorInstanceId} is an earlier one`, err));
		return false;
	}
}

/** The notice among a connection's open attention records, newest first, as the connection summary serves it. */
export function recordsRenamedNotice(
	records: readonly AttentionRecord[],
): { deleted_record_count: number } | null {
	const count = records.find((record) => record.reason_code === REASON_CODE)
		?.metadata.deleted_record_count;
	return typeof count === "number" ? { deleted_record_count: count } : null;
}
