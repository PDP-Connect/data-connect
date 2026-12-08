// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check on PostgreSQL while the server is building a records
 * index. Right after a start the server builds its records indexes in the
 * background with `CREATE INDEX CONCURRENTLY`. That build holds a lock on
 * `records` and then waits for every transaction that began earlier. The
 * check's fence is one of those and also needs the `records` lock, so the two
 * wait for each other and PostgreSQL ends one of them. It can end the fence,
 * and the person's request then failed with a server error. The fence runs
 * again when that happens, so the check completes.
 *
 * The order below makes the fence the one PostgreSQL ends, without a delay:
 *   1. a writer holds `records`, so the build waits for it while holding its lock;
 *   2. the check starts and waits for the build's lock on `records`;
 *   3. the writer ends, so the build moves on and waits for the check's fence.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { closeDb, initDb } from "../server/db.ts";
import { runFirstInviteCheck } from "../server/people-upgrade.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
} from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const { Client } = pg;

/** Poll PostgreSQL's own view of who is waiting; the wait is outside this process, so there is no event to hold. */
async function until(
	check: () => Promise<boolean>,
	what: string,
): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		// Exception: polls pg_stat_activity, which only reports the other session's lock wait.
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test(
	"the first-invite check completes when a records index build deadlocks with it",
	{ skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" },
	async () => {
		assert.ok(configuredPostgresTestUrl);
		await withTemporaryPostgresDatabase(
			{
				connectionString: configuredPostgresTestUrl,
				databaseName: `pdpp_test_people_fence_${crypto.randomBytes(4).toString("hex")}_1`,
			},
			async (databaseUrl) => {
				await initDb(":memory:");
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				const clients = ["writer", "build", "watch"].map(
					() => new Client({ connectionString: databaseUrl }),
				);
				const [writer, build, watch] = clients as [
					InstanceType<typeof Client>,
					InstanceType<typeof Client>,
					InstanceType<typeof Client>,
				];
				try {
					await Promise.all(clients.map((client) => client.connect()));
					const waiting = async (statement: string): Promise<boolean> =>
						((
							await watch.query(
								`SELECT 1 FROM pg_stat_activity
								  WHERE datname = current_database() AND wait_event_type = 'Lock'
								    AND query LIKE $1`,
								[`${statement}%`],
							)
						).rowCount ?? 0) > 0;

					const people = createPeopleStore();
					const admin = await people.adoptInstallOwner("owner_local");

					await writer.query("BEGIN");
					await writer.query("LOCK TABLE records IN ROW EXCLUSIVE MODE");
					const built = build
						.query(
							"CREATE INDEX CONCURRENTLY pdpp_test_fence_records_index ON records (stream)",
						)
						.then(
							() => "built",
							(error: unknown) => (error as { code?: string }).code ?? "failed",
						);
					await until(() => waiting("CREATE INDEX CONCURRENTLY"), "the build to wait for the writer");

					const check = runFirstInviteCheck(people, admin, "ada");
					await until(() => waiting("LOCK TABLE"), "the check to wait for the build's lock");

					await writer.query("COMMIT");
					const outcome = await check;
					assert.equal(outcome.kind, "ok");
					assert.equal(outcome.kind === "ok" && outcome.invitingAllowed, true);
					assert.notEqual(await people.readInvitingAllowedAt(), null);
					// Either side may be the one PostgreSQL ended; the build is background work that runs again.
					assert.match(await built, /^(built|40P01)$/);
				} finally {
					await Promise.allSettled(clients.map((client) => client.end()));
					await closePostgresStorage();
					closeDb();
				}
			},
		);
	},
);
