// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An update that changes how a source names its records clears nothing. The connection keeps its earlier records, and
 * the date of the change (`records_renamed_at`) tells them from later ones. The owner is told that importing the same
 * data again adds a second copy, and how many records they deleted may return: a delete is kept by the record's ID,
 * and the record returns under a new one. The notice is a stored attention record that asks nothing of the owner, so it
 * changes no status and holds back no sync. A connection has one, until it has no earlier record left.
 */

import { type AttentionRecord, createAttention } from "../runtime/attention.ts";
import { getConnectorManifest } from "./auth.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { systemScope } from "./person-scope.ts";
import { recordIdentityGenerationInUse } from "./record-identity-generation.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import {
	clearRecordsRenamed,
	countOwnerDeletedEarlierRecords,
	getConnectionNumbering,
	hasEarlierRecord,
	isEarlierRecord,
	listConnectedConnectorIds,
	listRenamedConnections,
	type RenamedConnection,
	stampRecordsRenamed,
} from "./stores/records-renamed-store.ts";

const REASON_CODE = "records_renamed";

// A connector update renames the records of every connection it has, whoever owns it.
const SCOPE = systemScope("date the records a connector update renamed");

type Log = (message: string) => void;

/** The connector's manifest as this server uses it, or null when it has none. */
type ReadManifest = (connectorKey: string) => Promise<unknown>;

const logWarning: Log = (message) => console.warn(message);

function failure(what: string, err: unknown): string {
	return `[records-renamed] ${what}: ${err instanceof Error ? err.message : String(err)}`;
}

const noticeId = (connectorInstanceId: string): string => `att_${REASON_CODE}_${connectorInstanceId}`;

/** The connection's notice while it is shown. */
async function shownNotice(connectorInstanceId: string): Promise<AttentionRecord | null> {
	const stored = await getDefaultConnectorAttentionStore().getAttentionById(noticeId(connectorInstanceId));
	return stored?.lifecycle === "open" ? stored : null;
}

async function writeNotice({ connectorId, connectorInstanceId }: RenamedConnection, deletedRecords: number): Promise<void> {
	// A published manifest names itself by the registry's URL; the connection, and every reader, has the short key.
	const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
	const record = createAttention({
		connection_id: connectorInstanceId,
		dedupe_key: `${connectorKey}:${connectorInstanceId}:${REASON_CODE}`,
		// No end date: uploads by hand can be many months apart, and it stays true while an earlier record is there.
		expires_at: null,
		id: noticeId(connectorInstanceId),
		metadata: { deleted_record_count: deletedRecords },
		now: new Date().toISOString(),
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

/**
 * Set a renamed connection's notice right: write the one it lacks, correct its count, or, when no earlier record is
 * left, end it and drop the date.
 */
async function settle(connection: RenamedConnection): Promise<void> {
	const shown = await shownNotice(connection.connectorInstanceId);
	if (!(await hasEarlierRecord(SCOPE, connection))) {
		if (shown) {
			await getDefaultConnectorAttentionStore().transitionAttention({ attentionId: shown.id, to: "resolved" });
		}
		await clearRecordsRenamed(SCOPE, connection);
		// An update that renamed the records again meanwhile has set a newer date, and its notice may be the one just ended.
		const now = await getConnectionNumbering(SCOPE, connection.connectorInstanceId);
		if (now?.renamedAt) {
			await settle({ ...now, renamedAt: now.renamedAt });
		}
		return;
	}
	const deletedRecords = await countOwnerDeletedEarlierRecords(SCOPE, connection);
	if (shown?.metadata.deleted_record_count !== deletedRecords) {
		await writeNotice(connection, deletedRecords);
	}
}

/**
 * Bring one connector's connections to the numbering of its manifest, and set their notices right. Runs after an
 * in-app registration and at start-up, so whatever one could not finish the next one does. A manifest that cannot be
 * read changes nothing. It never throws: the update it follows has already happened.
 */
export async function markRenamedRecords(
	connectorId: string,
	log: Log = logWarning,
	readManifest: ReadManifest = getConnectorManifest,
): Promise<void> {
	const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
	try {
		const manifest = await readManifest(connectorKey);
		if (!manifest) {
			return;
		}
		const generation = recordIdentityGenerationInUse(connectorKey, manifest);
		await stampRecordsRenamed(SCOPE, "connector_id", connectorKey, generation, new Date().toISOString());
		for (const connection of await listRenamedConnections(SCOPE, connectorKey)) {
			await settle(connection).catch((err: unknown) =>
				log(failure(`no notice for ${connection.connectorInstanceId}`, err)),
			);
		}
	} catch (err) {
		log(failure(`could not mark the records of ${connectorKey}`, err));
	}
}

/**
 * Every connector with a connection, for start-up. The server passes the reader that prefers an installed package, as
 * syncs and deletes do: an install that stopped before its manifest was stored has already changed the names.
 */
export async function markAllRenamedRecords(log: Log = logWarning, readManifest?: ReadManifest): Promise<void> {
	try {
		for (const connectorId of await listConnectedConnectorIds(SCOPE)) {
			await markRenamedRecords(connectorId, log, readManifest);
		}
	} catch (err) {
		log(failure("could not list the connections", err));
	}
}

/**
 * After an owner deleted one record: whether it is from before an update renamed the source's records, so the next
 * import may bring it back. If so, the notice counts it. Looks only at that record's connection. `manifest` is the one
 * the delete read.
 */
export async function noteOwnerDelete(
	{
		connectorInstanceId,
		manifest,
		stream,
		recordKey,
	}: { connectorInstanceId: string; manifest: unknown; stream: string; recordKey: string },
	log: Log = logWarning,
): Promise<boolean> {
	let earlier = false;
	try {
		let connection = await getConnectionNumbering(SCOPE, connectorInstanceId);
		const generation = connection && recordIdentityGenerationInUse(connection.connectorId, manifest);
		if (connection && generation !== null && connection.generation !== generation) {
			const now = new Date().toISOString();
			await stampRecordsRenamed(SCOPE, "connector_instance_id", connectorInstanceId, generation, now);
			connection = await getConnectionNumbering(SCOPE, connectorInstanceId);
		}
		if (!connection?.renamedAt) {
			return false;
		}
		const renamed = { ...connection, renamedAt: connection.renamedAt };
		earlier = await isEarlierRecord(SCOPE, renamed, stream, recordKey);
		// The delete of a later record changes no count; it only brings a notice that is missing.
		if (earlier || !(await shownNotice(connectorInstanceId))) {
			await settle(renamed);
		}
	} catch (err) {
		log(failure(`no notice for a delete on ${connectorInstanceId}`, err));
	}
	return earlier;
}

/** After an owner cleared a stream: the notice ends when that removed every earlier record. */
export async function noteRecordsCleared(connectorInstanceId: string, log: Log = logWarning): Promise<void> {
	try {
		const connection = await getConnectionNumbering(SCOPE, connectorInstanceId);
		if (connection?.renamedAt) {
			await settle({ ...connection, renamedAt: connection.renamedAt });
		}
	} catch (err) {
		log(failure(`could not set the notice of ${connectorInstanceId} right`, err));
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
