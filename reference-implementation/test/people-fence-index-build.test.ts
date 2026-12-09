// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check on PostgreSQL while the server builds a records index.
 *
 * After an update the server builds records indexes in the background with
 * `CREATE INDEX CONCURRENTLY`, which can run for minutes. Any lock that stops
 * record writers also conflicts with that build, so the check's fence does not
 * lock `records`. It locks `connector_instances` instead: every write to
 * `records` fires the source-revision trigger, which updates that source's
 * `connector_instances` row, so a record write waits for the fence and cannot
 * interleave with the check. These tests keep both halves true.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { closeDb, initDb } from "../server/db.ts";
import { OWNERSHIP_TABLES, runFirstInviteCheck } from "../server/people-upgrade.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import {
	createPeopleStore,
	type FenceTransaction,
} from "../server/stores/people-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const { Client } = pg;
type PgClient = InstanceType<typeof Client>;

/** Poll PostgreSQL's own view of who is waiting; the wait is outside this process, so there is no event to hold. */
async function until(check: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		// Exception: polls pg_stat_activity, which only reports the other session's lock wait.
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const INSERT_RECORD = `INSERT INTO records
	(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
	VALUES ('c', $1, 's', $2, '{}'::jsonb, 't', $2)`;

async function withPeopleDatabase(
	suffix: string,
	run: (databaseUrl: string) => Promise<void>,
): Promise<void> {
	assert.ok(configuredPostgresTestUrl);
	await withTemporaryPostgresDatabase(
		{
			connectionString: configuredPostgresTestUrl,
			databaseName: `pdpp_test_people_fence_${crypto.randomBytes(4).toString("hex")}_${suffix}`,
		},
		async (databaseUrl) => {
			await initDb(":memory:");
			await initPostgresStorage({ backend: "postgres", databaseUrl });
			try {
				await run(databaseUrl);
			} finally {
				await closePostgresStorage();
				closeDb();
			}
		},
	);
}

const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

async function connected(databaseUrl: string, count: number): Promise<PgClient[]> {
	const clients = Array.from({ length: count }, () => new Client({ connectionString: databaseUrl }));
	await Promise.all(clients.map((client) => client.connect()));
	return clients;
}

/** Whether a session whose statement starts with `statement` is waiting on a lock. */
async function lockWaiting(watch: PgClient, statement: string): Promise<boolean> {
	const found = await watch.query(
		`SELECT 1 FROM pg_stat_activity
		  WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
		[`${statement}%`],
	);
	return (found.rowCount ?? 0) > 0;
}

test(
	"allowing invitations succeeds while an index build on records is in progress, and sync writes and the build finish too",
	{ skip },
	() =>
		withPeopleDatabase("1", async (databaseUrl) => {
			const [holder, build, sync, watch] = (await connected(databaseUrl, 4)) as [
				PgClient,
				PgClient,
				PgClient,
				PgClient,
			];
			try {
				const people = createPeopleStore();
				const admin = await people.adoptInstallOwner("owner_local");

				// An open write on records keeps the build waiting while it holds its lock on records.
				await holder.query("BEGIN");
				await holder.query("LOCK TABLE records IN ROW EXCLUSIVE MODE");
				const built = build
					.query("CREATE INDEX CONCURRENTLY pdpp_test_fence_records_index ON records (stream)")
					.then(
						() => "built",
						(error: unknown) => (error as { code?: string }).code ?? "failed",
					);
				await until(
					() => lockWaiting(watch, "CREATE INDEX CONCURRENTLY"),
					"the build to wait for the open write",
				);

				const outcome = await runFirstInviteCheck(people, admin, "ada");
				assert.equal(outcome.kind, "ok");
				assert.equal(outcome.kind === "ok" && outcome.invitingAllowed, true);
				assert.notEqual(await people.readInvitingAllowedAt(), null);

				// A sync write goes through while the build is still going.
				await sync.query(INSERT_RECORD, ["a_source", "during-build"]);

				await holder.query("COMMIT");
				assert.equal(await built, "built");
				const inserted = await watch.query("SELECT count(*)::int AS n FROM records");
				assert.equal(inserted.rows[0]?.n, 1);
			} finally {
				await Promise.allSettled([holder, build, sync, watch].map((client) => client.end()));
			}
		}),
);

for (const [name, seed, statement, prefix] of [
	[
		"inserts",
		undefined,
		`${INSERT_RECORD}`,
		"INSERT INTO records",
	],
	[
		"updates",
		"seed",
		"UPDATE records SET record_json = '{\"changed\":true}'::jsonb WHERE connector_instance_id = $1",
		"UPDATE records",
	],
	["deletes", "seed", "DELETE FROM records WHERE connector_instance_id = $1", "DELETE FROM records"],
] as const) {
	test(
		`a record write that ${name} waits for the fence, for a source that exists or not, and commits after it`,
		{ skip },
		() =>
			withPeopleDatabase(`2${name[0]}`, async (databaseUrl) => {
				const [writer, watch] = (await connected(databaseUrl, 2)) as [PgClient, PgClient];
				try {
					const people = createPeopleStore();
					await people.adoptInstallOwner("owner_local");
					// No source row exists for this id; the write must wait all the same.
					const source = "a_source_that_does_not_exist";
					if (seed) await writer.query(INSERT_RECORD, [source, "seeded"]);
					const params = name === "inserts" ? [source, "waits-for-the-fence"] : [source];
					const order: string[] = [];
					let release: () => void = () => undefined;
					const gate = new Promise<void>((resolve) => {
						release = resolve;
					});
					let insideFence: () => void = () => undefined;
					const inside = new Promise<void>((resolve) => {
						insideFence = resolve;
					});

					const fence = people.withPeopleWriteFence(OWNERSHIP_TABLES, async () => {
						insideFence();
						await gate;
						order.push("fence ends");
					});
					await inside;
					const write = writer.query(statement, params).then(() => order.push("write commits"));
					await until(
						async () => (await lockWaiting(watch, prefix)) || order.includes("write commits"),
						"the record write to wait or finish",
					);
					assert.equal(
						order.includes("write commits"),
						false,
						`a record ${name.slice(0, -1)} must wait for the fence (source-revision trigger on records)`,
					);
					release();
					await Promise.all([fence, write]);
					assert.deepEqual(order, ["fence ends", "write commits"]);
				} finally {
					await Promise.allSettled([writer, watch].map((client) => client.end()));
				}
			}),
	);
}

test(
	"a record with an empty source id is not held by the fence, so the check counts it as not theirs",
	{ skip },
	() =>
		withPeopleDatabase("4", async (databaseUrl) => {
			// Product writes never carry an empty id (resolveStorageConnectorInstanceId rejects it), and the
			// source-revision trigger skips one. The check must still fail closed if one is ever there.
			const [writer] = (await connected(databaseUrl, 1)) as [PgClient];
			try {
				const people = createPeopleStore();
				const admin = await people.adoptInstallOwner("owner_local");
				await writer.query(INSERT_RECORD, ["", "empty-source"]);
				const outcome = await runFirstInviteCheck(people, admin, "ada");
				assert.equal(outcome.kind, "ok");
				assert.equal(outcome.kind === "ok" && outcome.invitingAllowed, false);
				assert.equal(outcome.kind === "ok" && outcome.ownership?.unowned.records, 1);
				assert.equal(await people.readInvitingAllowedAt(), null);
			} finally {
				await writer.end();
			}
		}),
);

test(
	"a fence that PostgreSQL ends for a deadlock runs again with its first attempt rolled back; other errors escape",
	{ skip },
	() =>
		withPeopleDatabase("3", async () => {
			const people = createPeopleStore();
			const admin = await people.adoptInstallOwner("owner_local");
			const nameNow = async () => (await people.findBySubject(admin.subjectId))?.signInName ?? null;
			const write = (tx: FenceTransaction, name: string) =>
				tx.exec("UPDATE people SET sign_in_name = ? WHERE subject_id = ?", [name, admin.subjectId]);

			// The deadlock ends attempt one after it wrote; the write must not survive.
			const seen: (string | null)[] = [];
			let attempts = 0;
			const result = await people.withPeopleWriteFence(["people"], async (tx) => {
				attempts += 1;
				seen.push(await nameNow());
				await write(tx, `attempt-${attempts}`);
				if (attempts === 1) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
				return "committed";
			});
			assert.equal(result, "committed");
			assert.equal(attempts, 2);
			assert.equal(seen[1], seen[0], "attempt two starts from the state before attempt one");
			assert.equal(await nameNow(), "attempt-2");

			// Any other error runs once and rolls back.
			let once = 0;
			await assert.rejects(
				people.withPeopleWriteFence(["people"], async (tx) => {
					once += 1;
					await write(tx, "never-kept");
					throw new Error("not a lock problem");
				}),
				/not a lock problem/u,
			);
			assert.equal(once, 1);
			assert.equal(await nameNow(), "attempt-2");
		}),
);
