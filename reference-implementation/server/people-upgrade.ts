// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check on an install that existed before several people did.
 *
 * Before anyone can be invited, the admin picks their sign-in name and the
 * server checks that everything already on the install belongs to them: every
 * source, record, app, app registration, token, sign-in, device approval,
 * collector, webhook, schedule and alert. Anything
 * owned by nobody the install knows (a leftover subject, a record whose source
 * is gone) is reported, and inviting stays off. Only a passing check records
 * "inviting allowed".
 *
 * The whole run is one transaction that excludes every other writer of the
 * tables it reads (`withPeopleWriteFence`): the name, the check and the
 * "inviting allowed" mark commit together or not at all. An interrupted run
 * leaves nothing behind and is safe to run again.
 */

import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { sqlAll, withSqlitePeopleFence, type SqliteFenceTransaction } from "./stores/people-store.ts";
import type {
	FenceTransaction,
	PeopleStore,
	PersonRecord,
} from "./stores/people-store.ts";

/**
 * Every independent authority root: a table whose rows carry their own owner
 * subject, so nothing else vouches for who they belong to. A new table with a
 * subject column must be listed here or named in IGNORED_SUBJECT_TABLES;
 * test/people-first-invite-roots.test.ts compares this list with both schemas.
 */
interface Root {
	/** What the admin reads in the summary. */
	readonly noun: string;
	readonly table: string;
	/** SQL expression holding the owner subject (may be NULL). */
	readonly subject: string | { pg: string; sqlite: string };
	/** Extra condition: only live rows count. */
	readonly live?: string;
	/** Count distinct values of this column instead of rows. */
	readonly distinct?: string;
	/**
	 * Rows that may have no subject yet because nobody has claimed them. A row
	 * with no subject that this condition does not cover counts as unowned:
	 * the check fails closed on NULL.
	 */
	readonly ownerlessOk?: string | { readonly pg: string; readonly sqlite: string };
}

/** The app a pending consent names; it is kept inside the request JSON, not in a column. */
const PENDING_CONSENT_CLIENT = {
	pg: "(params_json::jsonb)->'client'->>'client_id'",
	sqlite: "json_extract(params_json, '$.client.client_id')",
} as const;

function registrationUnused(pendingConsentClient: string): string {
	return `(registration_mode <> 'dynamic'
      OR (NOT EXISTS (SELECT 1 FROM grants WHERE grants.client_id = oauth_clients.client_id)
      AND NOT EXISTS (SELECT 1 FROM tokens WHERE tokens.client_id = oauth_clients.client_id)
      AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens WHERE oauth_refresh_tokens.client_id = oauth_clients.client_id)
      AND NOT EXISTS (SELECT 1 FROM owner_device_auth WHERE owner_device_auth.client_id = oauth_clients.client_id)
      AND NOT EXISTS (SELECT 1 FROM pending_consents WHERE ${pendingConsentClient} = oauth_clients.client_id)))`;
}

export const ROOTS: readonly Root[] = [
	{ noun: "sources", subject: "owner_subject_id", table: "connector_instances" },
	{ noun: "source settings", subject: "owner_subject_id", table: "connector_instance_groups" },
	{ noun: "source credentials", subject: "owner_subject_id", table: "connector_instance_credentials" },
	{ distinct: "client_id", noun: "apps", subject: "subject_id", table: "grants" },
	{ noun: "client metadata documents", subject: "owner_subject_id", table: "cimd_client_documents" },
	{ noun: "app packages", subject: "subject_id", table: "grant_packages" },
	{
		noun: "app registrations",
		subject: {
			pg: "(metadata_json::jsonb)->>'issuer_subject_id'",
			sqlite: "json_extract(metadata_json, '$.issuer_subject_id')",
		},
		// Pre-registered clients ship with the server and never carry an issuer. A
		// dynamic registration gets its issuer the first time anyone uses it, so
		// one with none must be unused: a grant, token, refresh token, device
		// approval or pending consent that names it makes the missing issuer count as
		// unowned.
		ownerlessOk: {
			pg: registrationUnused(PENDING_CONSENT_CLIENT.pg),
			sqlite: registrationUnused(PENDING_CONSENT_CLIENT.sqlite),
		},
		table: "oauth_clients",
	},
	{ live: "revoked = FALSE", noun: "tokens", subject: "subject_id", table: "tokens" },
	{ live: "status = 'active'", noun: "refresh tokens", subject: "subject_id", table: "oauth_refresh_tokens" },
	{ live: "revoked_at IS NULL", noun: "sign-ins", subject: "subject_id", table: "owner_sessions" },
	{ noun: "device approvals", ownerlessOk: "status = 'pending'", subject: "subject_id", table: "owner_device_auth" },
	{ live: "status = 'pending'", noun: "consent requests", subject: "owner_subject_id", table: "consent_challenges" },
	{ live: "status = 'pending'", noun: "pending consents", ownerlessOk: "status = 'pending'", subject: "subject_id", table: "pending_consents" },
	{ live: "revoked_at IS NULL", noun: "collectors", subject: "owner_subject_id", table: "device_exporters" },
	{ live: "status = 'pending'", noun: "collector enrollments", subject: "owner_subject_id", table: "device_enrollment_codes" },
	{ noun: "webhooks", subject: "subject_id", table: "client_event_subscriptions" },
	{ live: "revoked_at IS NULL", noun: "alerts", subject: "owner_subject_id", table: "web_push_subscriptions" },
	// A person's imports and their own Home choices are theirs; an admin gets no view of either.
	{ noun: "imports", subject: "owner_subject_id", table: "manual_import_sets" },
	{ noun: "Home choices", subject: "owner_subject_id", table: "owner_show_on_today_preferences" },
] as const;

/** Subject-bearing tables that are not authority roots, each with the reason. */
export const IGNORED_SUBJECT_TABLES: Readonly<Record<string, string>> = {
	acquisition_batches: "scoped by connector_instance_id, which is a source (checked)",
	browser_surface_leases: "surface_subject_id names a browser surface, not a person",
	browser_surface_replacement_receipts: "surface_subject_id names a browser surface, not a person",
	browser_surface_replacement_selection_override_batches: "surface_subject_id names a browser surface, not a person",
	browser_surface_replacement_selection_overrides: "surface_subject_id names a browser surface, not a person",
	browser_surfaces: "surface_subject_id names a browser surface, not a person",
	client_domain_verifications: "issuer is the server that re-ran the client's metadata check; keyed by client, owns no data",
	connector_instance_tombstones: "history of deleted sources, grants nothing",
	connector_lifecycle_locks: "owner_token is a lock holder, not a person",
	manual_upload_artifacts: "scoped by connector_instance_id, which is a source (checked)",
	owner_device_code_guesses: "a wrong-code counter for one person's device approvals; it holds no data the upgrade moves",
	pairwise_as_instance_authority: "derived from grants (checked)",
	pairwise_as_instance_authority_versions: "derived from grants (checked)",
	pairwise_identity_deployment: "issuer is the server",
	pairwise_identity_handles: "derived from grants (checked)",
	pairwise_identity_issuer_migrations: "issuer is the server",
	pairwise_identity_legacy_backfills: "issuer is the server",
	pairwise_identity_root_keys: "issuer is the server",
	pairwise_trusted_client_sectors: "issuer is the server",
	people: "the people themselves",
	people_oidc_admission: "who can join through the sign-in service; issuer names the service, not a person",
	people_oidc_last_groups: "the groups a sign-in service sent for an existing person, by foreign key; owns no data",
	people_oidc_not_let_back: "service identities of removed people that the join rule keeps out; grants nothing",
	people_oidc_rule_joins: "how an existing person joined, by foreign key, with the service account they joined as; owns no data",
	people_oidc_turned_away: "recent sign-ins the join rule did not let in; issuer names the service, and nobody here is named",
	people_oidc_config: "the household provider configuration; its test proof references an existing person",
	people_oidc_identities: "a sign-in method references an existing person by foreign key and owns no data",
	people_install_state: "records which person adopted the install; it is the identity, not an authority",
	record_rejection_quota: "scoped by owner of the source it counts (sources checked)",
	record_rejections: "scoped by connector_instance_id, which is a source (checked)",
	source_webhook_run_receipts: "scoped by connector_instance_id, which is a source (checked)",
	spine_events: "history, grants nothing",
	storage_migration_ledger: "lease_owner is a process, not a person",
};

export type OwnershipCounts = Readonly<Record<string, number>>;

export interface OwnershipCheck {
	readonly counts: OwnershipCounts;
	readonly passed: boolean;
	/** What the admin reads: "Everything here is yours: 12 sources, 3 apps." or what has no owner. */
	readonly summary: string;
	/** Things that belong to nobody the install knows. `records` counts sources, not rows. */
	readonly unowned: OwnershipCounts;
}

const SCHEDULE_ROOT = {
	noun: "schedules",
	owned: `SELECT COUNT(*) AS n FROM connector_schedules s WHERE EXISTS
  (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = s.connector_instance_id AND c.owner_subject_id = ?)`,
	unowned: `SELECT COUNT(*) AS n FROM connector_schedules s WHERE NOT EXISTS
  (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = s.connector_instance_id AND c.owner_subject_id = ?)`,
};

/** Connection ids that have records, found with one index probe each instead of reading every record. */
const DISTINCT_RECORD_SOURCES = `
  WITH RECURSIVE ids(id) AS (
    SELECT min(connector_instance_id) FROM records
    UNION ALL
    SELECT (SELECT min(connector_instance_id) FROM records WHERE connector_instance_id > ids.id)
      FROM ids WHERE ids.id IS NOT NULL
  )
  SELECT id FROM ids WHERE id IS NOT NULL`;

async function countRow(
	tx: FenceTransaction,
	sql: string,
	params: readonly unknown[],
): Promise<number> {
	const row = (await tx.query<{ n: number | string }>(sql, params))[0];
	return Number(row?.n ?? 0);
}

function subjectExpression(root: Root): string {
	if (typeof root.subject === "string") return root.subject;
	return isPostgresStorageBackend() ? root.subject.pg : root.subject.sqlite;
}

function rootCount(root: Root, owned: boolean): string {
	const subject = subjectExpression(root);
	const ownerlessOk =
		typeof root.ownerlessOk === "object"
			? isPostgresStorageBackend()
				? root.ownerlessOk.pg
				: root.ownerlessOk.sqlite
			: root.ownerlessOk;
	const who = owned
		? `${subject} = ?`
		: `((${subject} IS NULL AND NOT (${ownerlessOk ?? "1 = 0"})) OR ${subject} <> ?)`;
	const what = root.distinct ? `COUNT(DISTINCT ${root.distinct})` : "COUNT(*)";
	return `SELECT ${what} AS n FROM ${root.table} WHERE ${who}${root.live ? ` AND ${root.live}` : ""}`;
}

/**
 * Tables the check reads, for the fence to lock.
 *
 * `records` is left out on purpose. A lock that stops record writers also
 * conflicts with the `CREATE INDEX CONCURRENTLY` builds the server runs on
 * `records` after an update, which last minutes, so the check could not run
 * while one was going. The check reads `records` only to learn which sources
 * have rows, and the fence gets the same exclusion from `connector_instances`
 * (the first root): every write to `records` fires the source-revision
 * trigger (`pdpp_touch_connector_summary_source_row`, postgres-storage.ts),
 * which updates that source's `connector_instances` row, and so waits for the
 * fence's lock on that table and, once the fence holds it, cannot interleave.
 * That exclusion depends on the trigger staying on `records` and firing for
 * every row; the "a record write that inserts / updates / deletes waits for the
 * fence" tests in test/people-fence-index-build.test.ts fail if the trigger is
 * dropped or made conditional. The trigger skips an empty source id; product
 * writes never carry one (resolveStorageConnectorInstanceId rejects it), and
 * the check counts such a row as a source that is not theirs.
 */
export const OWNERSHIP_TABLES: readonly string[] = [
	...new Set([
		...ROOTS.map((root) => root.table),
		"connector_schedules",
		"people",
		"people_install_state",
	]),
];

/** Count what `adminSubject` owns, and what belongs to nobody the install knows. */
export async function checkOwnership(
	tx: FenceTransaction,
	adminSubject: string,
): Promise<OwnershipCheck> {
	const counts: Record<string, number> = {};
	const unowned: Record<string, number> = {};
	for (const root of ROOTS) {
		counts[root.noun] = (counts[root.noun] ?? 0) + (await countRow(tx, rootCount(root, true), [adminSubject]));
		unowned[root.noun] = (unowned[root.noun] ?? 0) + (await countRow(tx, rootCount(root, false), [adminSubject]));
	}
	counts[SCHEDULE_ROOT.noun] = await countRow(tx, SCHEDULE_ROOT.owned, [adminSubject]);
	unowned[SCHEDULE_ROOT.noun] = await countRow(tx, SCHEDULE_ROOT.unowned, [adminSubject]);
	const ownedSources = new Set(
		(
			await tx.query<{ connector_instance_id: string }>(
				"SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?",
				[adminSubject],
			)
		).map((row) => row.connector_instance_id),
	);
	const withRecords = await tx.query<{ id: string }>(DISTINCT_RECORD_SOURCES);
	const strayRecordSources = withRecords.filter((row) => !ownedSources.has(row.id)).length;
	return ownershipResult(counts, unowned, strayRecordSources);
}

function countRowSqlite(tx: SqliteFenceTransaction, sql: string, params: readonly unknown[]): number {
	return Number(tx.query<{ n: number | string }>(sql, params)[0]?.n ?? 0);
}

function checkOwnershipSqlite(
	tx: SqliteFenceTransaction,
	adminSubject: string,
): OwnershipCheck {
	const counts: Record<string, number> = {};
	const unowned: Record<string, number> = {};
	for (const root of ROOTS) {
		counts[root.noun] = (counts[root.noun] ?? 0) + (countRowSqlite(tx, rootCount(root, true), [adminSubject]));
		unowned[root.noun] = (unowned[root.noun] ?? 0) + (countRowSqlite(tx, rootCount(root, false), [adminSubject]));
	}
	counts[SCHEDULE_ROOT.noun] = countRowSqlite(tx, SCHEDULE_ROOT.owned, [adminSubject]);
	unowned[SCHEDULE_ROOT.noun] = countRowSqlite(tx, SCHEDULE_ROOT.unowned, [adminSubject]);
	const ownedSources = new Set(
		(
			tx.query<{ connector_instance_id: string }>(
				"SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?",
				[adminSubject],
			)
		).map((row) => row.connector_instance_id),
	);
	const withRecords = tx.query<{ id: string }>(DISTINCT_RECORD_SOURCES);
	const strayRecordSources = withRecords.filter((row) => !ownedSources.has(row.id)).length;
	return ownershipResult(counts, unowned, strayRecordSources);
}

function ownershipResult(counts: Record<string, number>, unowned: Record<string, number>, strayRecordSources: number): OwnershipCheck {
	const found = [
		...Object.entries(unowned)
			.filter(([, n]) => n > 0)
			.map(([noun, n]) => `${n} ${noun}`),
		...(strayRecordSources > 0
			? [`records from ${strayRecordSources} sources that are not yours`]
			: []),
	];
	unowned.records = strayRecordSources;
	if (found.length > 0) {
		return {
			counts,
			passed: false,
			summary: `Some things here have no owner: ${found.join(", ")}. Inviting stays off until they are sorted out.`,
			unowned,
		};
	}
	const have = Object.entries(counts)
		.filter(([, n]) => n > 0)
		.map(([noun, n]) => `${n} ${noun}`);
	return {
		counts,
		passed: true,
		summary: `Everything here is yours${have.length > 0 ? `: ${have.join(", ")}` : ""}.`,
		unowned,
	};
}

export type FirstInviteStep = "name_saved" | "checked";

export interface FirstInviteResult {
	readonly invitingAllowed: boolean;
	readonly ownership: OwnershipCheck | null;
	readonly signInName: string;
}

export type FirstInviteOutcome =
	| ({ readonly kind: "ok" } & FirstInviteResult)
	| { readonly kind: "name_taken" }
	| { readonly kind: "name_locked" };

export interface FirstInviteOptions {
	/** Called after each step, inside the transaction. Throwing rolls everything back, as a crash would. */
	readonly checkpoint?: (step: FirstInviteStep) => void | Promise<void>;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Run the first-invite check for `admin`, all in one fenced transaction: read
 * the mark, fix the name, check ownership, record "inviting allowed" only on
 * a pass. A second request waits for the fence, then sees the first's result,
 * so two names cannot overwrite each other and nothing can be added between
 * the check and the mark.
 */
export async function runFirstInviteCheck(
	people: PeopleStore,
	admin: Pick<PersonRecord, "subjectId">,
	signInName: string,
	options: FirstInviteOptions = {},
): Promise<FirstInviteOutcome> {
	const checkpoint = options.checkpoint ?? (() => undefined);
	if (!isPostgresStorageBackend()) {
		// Checkpoints may yield; no transaction can remain open on the shared connection.
		await checkpoint("name_saved");
		await checkOwnership({ query: sqlAll, exec: async () => { throw new Error("read only"); } }, admin.subjectId);
		await checkpoint("checked");
		return await withSqlitePeopleFence((tx): FirstInviteOutcome => {
			const actor = tx.query<{ sign_in_name: string | null }>(
				"SELECT sign_in_name FROM people WHERE subject_id = ? AND is_admin = 1 AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL", [admin.subjectId],
			)[0];
			if (!actor) throw new Error("person_inactive");
			const marked = tx.query<{ inviting_allowed_at: number | null }>("SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1")[0]?.inviting_allowed_at;
			if (marked != null) {
				if (actor.sign_in_name !== signInName) return { kind: "name_locked" };
				return { invitingAllowed: true, kind: "ok", ownership: null, signInName };
			}
			if (actor.sign_in_name !== signInName) {
				if (tx.query("SELECT 1 AS n FROM people WHERE sign_in_name = ? AND subject_id <> ?", [signInName, admin.subjectId]).length) return { kind: "name_taken" };
				tx.exec("UPDATE people SET sign_in_name = ? WHERE subject_id = ?", [signInName, admin.subjectId]);
			}
			const ownership = checkOwnershipSqlite(tx, admin.subjectId);
			if (ownership.passed) {
				const now = nowSeconds();
				tx.exec(`INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
				 ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, ?)`, [now, now]);
			}
			return { invitingAllowed: ownership.passed, kind: "ok", ownership, signInName };
		});
	}
	return await people.withPeopleWriteFence(OWNERSHIP_TABLES, async (tx) => {
		const marked = (
			await tx.query<{ inviting_allowed_at: number | string | null }>(
				"SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1",
			)
		)[0]?.inviting_allowed_at;
		const current = (
			await tx.query<{ sign_in_name: string | null }>(
				"SELECT sign_in_name FROM people WHERE subject_id = ?",
				[admin.subjectId],
			)
		)[0]?.sign_in_name ?? null;
		if (marked !== null && marked !== undefined) {
			// Already passed. The name was fixed when it did.
			if (current !== signInName) return { kind: "name_locked" } as const;
			return { invitingAllowed: true, kind: "ok", ownership: null, signInName } as const;
		}
		if (current !== signInName) {
			const taken = await tx.query(
				"SELECT 1 AS n FROM people WHERE sign_in_name = ? AND subject_id <> ?",
				[signInName, admin.subjectId],
			);
			if (taken.length > 0) return { kind: "name_taken" } as const;
			await tx.exec("UPDATE people SET sign_in_name = ? WHERE subject_id = ?", [
				signInName,
				admin.subjectId,
			]);
		}
		await checkpoint("name_saved");
		const ownership = await checkOwnership(tx, admin.subjectId);
		await checkpoint("checked");
		if (ownership.passed) {
			await tx.exec(
				`INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
         ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, ?)`,
				[nowSeconds(), nowSeconds()],
			);
		}
		return {
			invitingAllowed: ownership.passed,
			kind: "ok",
			ownership,
			signInName,
		} as const;
	});
}
