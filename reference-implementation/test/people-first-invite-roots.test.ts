// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Everything here is yours" must cover every independent authority root: a
 * table whose rows carry their own owner subject. One stray row owned by a
 * subject nobody knows, in each kind of table, must keep inviting off and be
 * named. The check and the "inviting allowed" mark are one fenced transaction,
 * so nothing can slip in between them, and two requests cannot overwrite each
 * other's sign-in name. Both backends.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import {
	IGNORED_SUBJECT_TABLES,
	ROOTS,
	runFirstInviteCheck,
} from "../server/people-upgrade.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

async function exec(sql: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(
			sql.replace(/\?/gu, () => `$${++index}`),
			params,
		);
		return;
	}
	getDb()
		.prepare(sql)
		.run(...params);
}

async function subjectBearingTables(): Promise<string[]> {
	const pattern = /subject|owner|issuer/u;
	if (isPostgresStorageBackend()) {
		const result = await postgresQuery<{ table_name: string }>(
			`SELECT DISTINCT table_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name ~ 'subject|owner|issuer'`,
		);
		return result.rows.map((row) => row.table_name);
	}
	const tables = getDb()
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
		.all<{ name: string }>();
	return tables
		.filter((table) =>
			getDb()
				.prepare(`PRAGMA table_info(${table.name})`)
				.all<{ name: string }>()
				.some((column) => pattern.test(column.name)),
		)
		.map((table) => table.name);
}

eachBackend(
	"every table with a subject column is an authority root or has a stated reason to be ignored",
	async () => {
		const rootTables = new Set(ROOTS.map((root) => root.table));
		const ignored = new Set(Object.keys(IGNORED_SUBJECT_TABLES));
		const found = await subjectBearingTables();
		const unclassified = found.filter(
			(table) => !(rootTables.has(table) || ignored.has(table)),
		);
		assert.deepEqual(
			unclassified,
			[],
			"classify these in people-upgrade.ts: add a ROOTS entry, or an IGNORED_SUBJECT_TABLES entry with the reason",
		);
		// oauth_clients keeps its issuer inside metadata_json, so it has no column.
		const keptInJson = new Set(["oauth_clients"]);
		for (const table of [...rootTables, ...ignored]) {
			if (keptInJson.has(table)) continue;
			assert.ok(
				found.includes(table),
				`${table} is classified but has no subject column: take it out of people-upgrade.ts`,
			);
		}
	},
);

const STRAY_SUBJECT = "a_subject_nobody_knows";

const STRAYS: Record<string, { sql: string; params: unknown[] }> = {
	"sign-ins": {
		params: ["stray-hash", "stray-public", STRAY_SUBJECT, "stray", 1, 4_000_000_000, 1],
		sql: `INSERT INTO owner_sessions(id_hash, session_id, subject_id, label, created_at, expires_at, last_seen_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)`,
	},
	"device approvals": {
		params: ["dev-code", "USER-CODE", "pdpp_cli", "approved", STRAY_SUBJECT, "2026-01-01", "2026-01-02"],
		sql: `INSERT INTO owner_device_auth(device_code, user_code, client_id, status, subject_id, created_at, expires_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)`,
	},
	"app registrations": {
		params: [
			"stray-client",
			"dynamic",
			"none",
			JSON.stringify({ client_name: "stray", issuer_subject_id: STRAY_SUBJECT }),
			"2026-01-01",
			"2026-01-01",
		],
		sql: `INSERT INTO oauth_clients(client_id, registration_mode, token_endpoint_auth_method, metadata_json, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?)`,
	},
	"refresh tokens": {
		params: ["stray-refresh", "family-1", 1, "pdpp_cli", STRAY_SUBJECT, "active", "2026-01-01"],
		sql: `INSERT INTO oauth_refresh_tokens(refresh_token_hash, family_id, generation, client_id, subject_id, status, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)`,
	},
	"consent requests": {
		params: ["stray-consent", STRAY_SUBJECT, "{}", "{}", "{}", "pending", "2026-01-01", "2099-01-01"],
		sql: `INSERT INTO consent_challenges(id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, status, created_at, expires_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
	},
	"app packages": {
		params: ["stray-package", STRAY_SUBJECT, "pdpp_cli", "active", "{}", "2026-01-01", "2026-01-01"],
		sql: `INSERT INTO grant_packages(package_id, subject_id, client_id, status, package_json, created_at, approved_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)`,
	},
	"collector enrollments": {
		params: ["stray-enroll", "stray-code-hash", STRAY_SUBJECT, "gmail", "binding", "pending", "2026-01-01", "2099-01-01"],
		sql: `INSERT INTO device_enrollment_codes(enrollment_code_id, code_hash, owner_subject_id, connector_id, local_binding_id, status, created_at, expires_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
	},
};

for (const [noun, stray] of Object.entries(STRAYS)) {
	eachBackend(
		`a stray row in ${noun} owned by nobody the install knows keeps inviting off and is named`,
		async () => {
			const people = createPeopleStore();
			const admin = await people.adoptInstallOwner("owner_local");
			await exec(stray.sql, stray.params);
			const outcome = await runFirstInviteCheck(people, admin, "ada");
			assert.equal(outcome.kind, "ok");
			assert.ok(outcome.kind === "ok" && outcome.ownership);
			assert.equal(outcome.invitingAllowed, false);
			assert.equal(outcome.ownership.passed, false);
			assert.equal(outcome.ownership.unowned[noun], 1, `${noun} is counted`);
			assert.match(outcome.ownership.summary, new RegExp(`1 ${noun}`, "u"));
			assert.equal(await people.readInvitingAllowedAt(), null);
		},
	);
}

async function deviceApprovalWithNoSubject(status: string) {
	const people = createPeopleStore();
	const admin = await people.adoptInstallOwner("owner_local");
	await exec(
		`INSERT INTO owner_device_auth(device_code, user_code, client_id, status, subject_id, created_at, expires_at)
     VALUES('code', 'USER-CODE', 'pdpp_cli', ?, NULL, '2026-01-01', '2026-01-02')`,
		[status],
	);
	const outcome = await runFirstInviteCheck(people, admin, "ada");
	assert.ok(outcome.kind === "ok" && outcome.ownership);
	return { outcome, people };
}

eachBackend(
	"a device approval nobody has answered yet has no owner and does not stop inviting",
	async () => {
		const { outcome } = await deviceApprovalWithNoSubject("pending");
		assert.equal(outcome.kind === "ok" && outcome.ownership?.passed, true);
	},
);

eachBackend(
	"an answered device approval with no subject counts as unowned and keeps inviting off",
	async () => {
		const { outcome, people } = await deviceApprovalWithNoSubject("approved");
		assert.ok(outcome.kind === "ok" && outcome.ownership);
		assert.equal(outcome.ownership.passed, false);
		assert.equal(outcome.ownership.unowned["device approvals"], 1);
		assert.equal(await people.readInvitingAllowedAt(), null);
	},
);

eachBackend(
	"an app registration nobody has used (no issuer) does not stop inviting",
	async () => {
		const people = createPeopleStore();
		const admin = await people.adoptInstallOwner("owner_local");
		await exec(
			`INSERT INTO oauth_clients(client_id, registration_mode, token_endpoint_auth_method, metadata_json, created_at, updated_at)
       VALUES('unused-client', 'dynamic', 'none', '{"client_name":"unused"}', '2026-01-01', '2026-01-01')`,
		);
		const outcome = await runFirstInviteCheck(people, admin, "ada");
		assert.ok(outcome.kind === "ok" && outcome.ownership);
		assert.equal(outcome.ownership.passed, true);
	},
);

eachBackend(
	"two requests with different names cannot overwrite each other: one wins, the other is told the name is fixed",
	async () => {
		const people = createPeopleStore();
		const admin = await people.adoptInstallOwner("owner_local");
		const results = await Promise.all([
			runFirstInviteCheck(people, admin, "ada"),
			runFirstInviteCheck(people, admin, "zed"),
		]);
		const winners = results.filter((result) => result.kind === "ok");
		assert.equal(winners.length, 1, "exactly one request got through");
		assert.equal(
			results.filter((result) => result.kind === "name_locked").length,
			1,
			"the other was refused",
		);
		const winner = winners[0];
		assert.ok(winner && winner.kind === "ok");
		assert.equal(
			(await people.findBySubject("owner_local"))?.signInName,
			winner.signInName,
			"the stored name is the winner's",
		);
		assert.ok(await people.readInvitingAllowedAt());
	},
);

eachBackend("a failed commit leaves no name and no mark", async () => {
	const people = createPeopleStore();
	const admin = await people.adoptInstallOwner("owner_local");
	await assert.rejects(
		runFirstInviteCheck(people, admin, "ada", {
			checkpoint(step) {
				if (step === "checked") throw new Error("commit failed");
			},
		}),
		/commit failed/u,
	);
	assert.equal((await people.findBySubject("owner_local"))?.signInName, null);
	assert.equal(await people.readInvitingAllowedAt(), null);
});

eachBackend(
	"a write that arrives between the check and the mark waits for the commit (PostgreSQL; SQLite holds its write lock)",
	async () => {
		if (!isPostgresStorageBackend()) return;
		const people = createPeopleStore();
		const admin = await people.adoptInstallOwner("owner_local");
		let insertDone = false;
		let insert: Promise<unknown> | null = null;
		const outcome = await runFirstInviteCheck(people, admin, "ada", {
			async checkpoint(step) {
				if (step !== "checked") return;
				// Another connection tries to add a foreign-owned sign-in right now.
				insert = postgresQuery(
					`INSERT INTO owner_sessions(id_hash, session_id, subject_id, label, created_at, expires_at, last_seen_at)
           VALUES('late', 'late-public', '${STRAY_SUBJECT}', 'late', 1, 4000000000, 1)`,
				).then(() => {
					insertDone = true;
				});
				await new Promise((resolve) => setTimeout(resolve, 40));
				assert.equal(
					insertDone,
					false,
					"the late write is held back until the commit",
				);
			},
		});
		assert.equal(outcome.kind, "ok");
		assert.ok(insert);
		await insert;
		assert.ok(
			await people.readInvitingAllowedAt(),
			"what was checked is what was committed",
		);
	},
);
