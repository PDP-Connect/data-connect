// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Everything search keeps about one connection, on both backends. */

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged, writeTransaction } from "../../lib/db.ts";
import { getDb } from "../db.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, withPostgresTransaction } from "../postgres-storage.ts";
import { setSqliteLexicalSecureDelete } from "./lexical-index-settings-store.ts";

const SEARCH_TABLES = [
	"lexical_search_index",
	"lexical_search_meta",
	"semantic_search_blob",
	"semantic_search_meta",
	"semantic_search_backfill_progress",
] as const;

/** The kept pages of a search under way: each row holds text of the records it found, of any connection. */
const SEARCH_PAGE_TABLES = ["lexical_search_snapshots", "semantic_search_snapshots"] as const;

/**
 * Deletes a connection's search rows, both kinds, in one transaction. A kept search page that names the connection goes
 * too, so the next page of that search asks again. It goes by connection and not by stream: a stream
 * whose records are already gone can still have search rows, and nothing else would name it. It needs no embedding
 * backend, so rows written while one was configured go too.
 */
export async function deleteConnectionSearchRows(scope: SystemScope, connectorInstanceId: string): Promise<void> {
	requireSystemScope(scope);
	if (isPostgresStorageBackend()) {
		await withPostgresTransaction(
			async (client) => {
				for (const table of SEARCH_TABLES) {
					await client.query(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [connectorInstanceId]);
				}
				for (const table of SEARCH_PAGE_TABLES) {
					await client.query(`DELETE FROM ${table} WHERE position($1 in results_json::text) > 0`, [connectorInstanceId]);
				}
			},
			{ lockConnectorInstanceId: connectorInstanceId },
		);
		return;
	}
	writeTransaction(() => {
		// Off for a bulk removal, as in `removeSqliteLexicalStream` (server/search.ts).
		setSqliteLexicalSecureDelete(false);
		try {
			for (const table of [...sqliteVectorTables(), ...SEARCH_TABLES]) {
				// REVIEWED-DYNAMIC: table names are constants; the connection id is bound.
				execDynamicSqlAcknowledged(`DELETE FROM ${table} WHERE connector_instance_id = ?`, [connectorInstanceId]);
			}
			for (const table of SEARCH_PAGE_TABLES) {
				// REVIEWED-DYNAMIC: table names are constants; the connection id is bound.
				execDynamicSqlAcknowledged(`DELETE FROM ${table} WHERE instr(results_json, ?) > 0`, [connectorInstanceId]);
			}
		} finally {
			setSqliteLexicalSecureDelete(true);
		}
	});
}

/** The vector table exists only once a sqlite-vec backend has run, and can be written only with the extension loaded. */
function sqliteVectorTables(): string[] {
	// REVIEWED-DYNAMIC: a constant catalog read.
	const [exists] = [
		...iterateDynamicSqlAcknowledged("SELECT 1 FROM sqlite_master WHERE name = 'semantic_search_vec'"),
	];
	return exists && getDb().vectorIndexKind === "sqlite-vec"
		? ["semantic_search_vec", "semantic_search_rowid"]
		: ["semantic_search_rowid"];
}
