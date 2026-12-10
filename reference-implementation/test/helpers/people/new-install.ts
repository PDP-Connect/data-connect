// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	closePostgresStorage,
	initPostgresStorage,
	postgresQuery,
} from "../../../server/postgres-storage.ts";

/**
 * For test files whose Postgres cases share one database and each name their
 * own owner. A real install refuses to start under an owner other than the one
 * that adopted it, and refuses to adopt a new owner while the data it holds belongs
 * to another one. So each such start forgets the previous case's adoption and the
 * data that case seeded under its owner, as if every case began on a new install.
 * A case that restarts the same install passes keepData, so its data survives the restart.
 */
export async function forgetInstallOwner(databaseUrl: string, options: { readonly keepData?: boolean } = {}): Promise<void> {
	await initPostgresStorage({ backend: "postgres", databaseUrl });
	try {
		await postgresQuery("UPDATE people_install_state SET adopted_subject_id = NULL");
		await postgresQuery("DELETE FROM people");
		if (options.keepData) return;
		// The tables the start-up owner check reads (INSTALL_DATA_TABLES in people-store.ts), with what hangs off them.
		await postgresQuery(
			"TRUNCATE connector_instances, connector_instance_groups, grants, owner_show_on_today_preferences CASCADE",
		);
	} finally {
		await closePostgresStorage();
	}
}
