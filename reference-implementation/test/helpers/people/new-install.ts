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
 * that adopted it, so each such start forgets the previous case's adoption
 * first, as if every case began on a new install. Data stays; only who adopted
 * the install resets.
 */
export async function forgetInstallOwner(databaseUrl: string): Promise<void> {
	await initPostgresStorage({ backend: "postgres", databaseUrl });
	try {
		await postgresQuery("UPDATE people_install_state SET adopted_subject_id = NULL");
		await postgresQuery("DELETE FROM people");
	} finally {
		await closePostgresStorage();
	}
}
