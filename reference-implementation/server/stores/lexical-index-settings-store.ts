// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Settings of the SQLite full-text index. They are stored in the database and apply to every row. */

import { execDynamicSqlAcknowledged } from "../../lib/db.ts";

/** With `secure-delete` on, the index rewrites each removed term in place, so no removed word stays in its segments. */
export function setSqliteLexicalSecureDelete(on: boolean): void {
	// REVIEWED-DYNAMIC: an FTS5 configuration command with a literal 0 or 1; FTS5 refuses a bound JavaScript number.
	execDynamicSqlAcknowledged(
		`INSERT INTO lexical_search_index(lexical_search_index, rank) VALUES('secure-delete', ${on ? 1 : 0})`,
	);
}
