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
export interface Root {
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
	/**
	 * Only for a root whose owner sits inside a document: the rows "Make them mine" can write an owner into.
	 * A row this does not cover (a document that is not an object, or is not valid JSON) still counts as
	 * unowned, so the check fails and says so, but it is never rewritten: its content is not ours to replace.
	 */
	readonly claimableShape?: { readonly pg: string; readonly sqlite: string };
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
			// A document that is not valid JSON makes json_extract raise and stop the whole check.
			sqlite: "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.issuer_subject_id') END",
		},
		// A JSON object takes the key; JSON null (or a missing document) starts from {}. An array, a string, a
		// number or invalid text holds something else: leave it as it is.
		claimableShape: {
			pg: "(metadata_json IS NULL OR jsonb_typeof(metadata_json::jsonb) IN ('object', 'null'))",
			sqlite: "(metadata_json IS NULL OR (json_valid(metadata_json) AND json_type(metadata_json) IN ('object', 'null')))",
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
	/** Rows with no owner at all (the part of `unowned` that "Make them mine" can assign). */
	readonly claimable: number;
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

function ownerlessAllowed(root: Root): string | undefined {
	return typeof root.ownerlessOk === "object"
		? isPostgresStorageBackend()
			? root.ownerlessOk.pg
			: root.ownerlessOk.sqlite
		: root.ownerlessOk;
}

function claimableShape(root: Root): string {
	if (!root.claimableShape) return "";
	return ` AND ${isPostgresStorageBackend() ? root.claimableShape.pg : root.claimableShape.sqlite}`;
}

/** `owned`: the admin's. `unowned`: no owner, or someone else. `unassigned`: no owner at all, and a claim can set one. */
export function rootCount(root: Root, mode: "owned" | "unowned" | "unassigned"): string {
	const subject = subjectExpression(root);
	const ownerless = `${subject} IS NULL AND NOT (${ownerlessAllowed(root) ?? "1 = 0"})`;
	const who =
		mode === "owned"
			? `${subject} = ?`
			: mode === "unassigned"
				? `${ownerless}${claimableShape(root)}`
				: `((${ownerless}) OR ${subject} <> ?)`;
	// The apps summary counts an app once however many grants it has; what a claim can take is the rows it updates.
	const what = root.distinct && mode !== "unassigned" ? `COUNT(DISTINCT ${root.distinct})` : "COUNT(*)";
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
		counts[root.noun] = (counts[root.noun] ?? 0) + (await countRow(tx, rootCount(root, "owned"), [adminSubject]));
		unowned[root.noun] = (unowned[root.noun] ?? 0) + (await countRow(tx, rootCount(root, "unowned"), [adminSubject]));
	}
	let claimable = 0;
	for (const root of ROOTS) {
		claimable += await countRow(tx, rootCount(root, "unassigned"), []);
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
	return ownershipResult(counts, unowned, strayRecordSources, claimable);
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
		counts[root.noun] = (counts[root.noun] ?? 0) + (countRowSqlite(tx, rootCount(root, "owned"), [adminSubject]));
		unowned[root.noun] = (unowned[root.noun] ?? 0) + (countRowSqlite(tx, rootCount(root, "unowned"), [adminSubject]));
	}
	let claimable = 0;
	for (const root of ROOTS) claimable += countRowSqlite(tx, rootCount(root, "unassigned"), []);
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
	return ownershipResult(counts, unowned, strayRecordSources, claimable);
}

function ownershipResult(counts: Record<string, number>, unowned: Record<string, number>, strayRecordSources: number, claimable: number): OwnershipCheck {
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
			claimable,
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
		claimable,
	};
}

export type FirstInviteStep = "name_saved" | "checked";

export interface FirstInviteResult {
	/** The admin's name as stored when the transaction ended: what a page shows, whatever was typed. */
	readonly displayName: string;
	readonly invitingAllowed: boolean;
	readonly ownership: OwnershipCheck | null;
	/** Rows with no owner the check made the admin's before it answered (see FIRST_OWNER_ONLY). */
	readonly claimed: number;
	/**
	 * "Make them mine" can be offered: the check did not pass and the server has only ever had this person, read in
	 * the same locked step as the check (FIRST_OWNER_ONLY), as claimUnassigned reads it.
	 */
	readonly claimOffered: boolean;
	readonly signInName: string;
}

export type FirstInviteOutcome =
	| ({ readonly kind: "ok" } & FirstInviteResult)
	| { readonly kind: "name_taken" }
	| { readonly kind: "name_locked" };

export interface FirstInviteOptions {
	/** Called after each step, inside the transaction. Throwing rolls everything back, as a crash would. */
	readonly checkpoint?: (step: FirstInviteStep) => void | Promise<void>;
	/** The name people see for the admin. Saved with the sign-in name, before the check passes. */
	readonly displayName?: string;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * True (a count of 1) on a server that has only ever had this one person: removed and purged people count. Only
 * there can nobody but the admin own what the check finds, so only there is anything made theirs. The check runs
 * only before inviting is allowed, and a second person can only join after it is.
 */
const FIRST_OWNER_ONLY = "SELECT COUNT(*) AS n FROM people";

/** Record that inviting is allowed, once: the first pass's time is kept. Takes the time twice. */
const MARK_INVITING_ALLOWED = `INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
 ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, ?)`;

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
			const actor = tx.query<{ name: string | null; sign_in_name: string | null }>(
				"SELECT name, sign_in_name FROM people WHERE subject_id = ? AND is_admin = 1 AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL", [admin.subjectId],
			)[0];
			if (!actor) throw new Error("person_inactive");
			const marked = tx.query<{ inviting_allowed_at: number | null }>("SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1")[0]?.inviting_allowed_at;
			if (marked != null) {
				if (actor.sign_in_name !== signInName) return { kind: "name_locked" };
				// Already passed: nothing is written, so the stored name is the answer, not the one typed.
				return { claimOffered: false, claimed: 0, displayName: actor.name ?? "", invitingAllowed: true, kind: "ok", ownership: null, signInName };
			}
			if (actor.sign_in_name !== signInName) {
				if (tx.query("SELECT 1 AS n FROM people WHERE sign_in_name = ? AND subject_id <> ?", [signInName, admin.subjectId]).length) return { kind: "name_taken" };
				tx.exec("UPDATE people SET sign_in_name = ? WHERE subject_id = ?", [signInName, admin.subjectId]);
			}
			if (options.displayName) tx.exec("UPDATE people SET name = ?, name_source = 'typed' WHERE subject_id = ?", [options.displayName, admin.subjectId]);
			let ownership = checkOwnershipSqlite(tx, admin.subjectId);
			let claimed = 0;
			const firstOwnerOnly = Number(tx.query<{ n: number }>(FIRST_OWNER_ONLY)[0]?.n) === 1;
			if (!ownership.passed && ownership.claimable > 0 && firstOwnerOnly) {
				for (const root of ROOTS) claimed += tx.exec(claimStatement(root, "no owner"), [admin.subjectId]);
				ownership = checkOwnershipSqlite(tx, admin.subjectId);
			}
			if (ownership.passed) {
				const now = nowSeconds();
				tx.exec(MARK_INVITING_ALLOWED, [now, now]);
			}
			return { claimOffered: !ownership.passed && firstOwnerOnly, claimed, displayName: options.displayName || (actor.name ?? ""), invitingAllowed: ownership.passed, kind: "ok", ownership, signInName };
		});
	}
	return await people.withPeopleWriteFence(OWNERSHIP_TABLES, async (tx) => {
		const marked = (
			await tx.query<{ inviting_allowed_at: number | string | null }>(
				"SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1",
			)
		)[0]?.inviting_allowed_at;
		const stored = (
			await tx.query<{ name: string | null; sign_in_name: string | null }>(
				"SELECT name, sign_in_name FROM people WHERE subject_id = ?",
				[admin.subjectId],
			)
		)[0];
		const current = stored?.sign_in_name ?? null;
		if (marked !== null && marked !== undefined) {
			// Already passed. The name was fixed when it did.
			if (current !== signInName) return { kind: "name_locked" } as const;
			return { claimOffered: false, claimed: 0, displayName: stored?.name ?? "", invitingAllowed: true, kind: "ok", ownership: null, signInName } as const;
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
		if (options.displayName) {
			await tx.exec("UPDATE people SET name = ?, name_source = 'typed' WHERE subject_id = ?", [options.displayName, admin.subjectId]);
		}
		await checkpoint("name_saved");
		let ownership = await checkOwnership(tx, admin.subjectId);
		let claimed = 0;
		const firstOwnerOnly = (await countRow(tx, FIRST_OWNER_ONLY, [])) === 1;
		if (!ownership.passed && ownership.claimable > 0 && firstOwnerOnly) {
			for (const root of ROOTS) claimed += await tx.exec(claimStatement(root, "no owner"), [admin.subjectId]);
			ownership = await checkOwnership(tx, admin.subjectId);
		}
		await checkpoint("checked");
		if (ownership.passed) {
			const now = nowSeconds();
			await tx.exec(MARK_INVITING_ALLOWED, [now, now]);
		}
		return {
			claimOffered: !ownership.passed && firstOwnerOnly,
			claimed,
			displayName: options.displayName || (stored?.name ?? ""),
			invitingAllowed: ownership.passed,
			kind: "ok",
			ownership,
			signInName,
		} as const;
	});
}

/** The names a page last had checked, as the server normalises them (sign-in name in lower case, name trimmed). */
export interface CheckedNames {
	readonly displayName: string;
	readonly signInName: string;
}

export type ClaimOutcome =
	/** The rows were assigned and the check ran again; the names are the stored ones. */
	| ({ readonly kind: "claimed"; readonly claimed: number } & FirstInviteResult)
	/** The admin has no sign-in name yet: the check has never run, so nothing is offered. */
	| { readonly kind: "check_required" }
	/** The stored names are not the ones the caller last checked: another page changed them. Nothing was assigned. */
	| { readonly kind: "names_changed"; readonly displayName: string; readonly signInName: string }
	| { readonly kind: "forbidden" }
	| { readonly kind: "several_people" }
	/** The server has had another person, or has already allowed inviting: unowned rows are no longer surely the admin's. */
	| { readonly kind: "not_first_owner" };

/**
 * Set `adminSubject` as the owner of rows of `root`. "no owner": only rows with none; the check does this on its
 * own. "no person": also rows whose owner id names no person here, not even a removed or purged one ("Make them
 * mine", after the admin asked). Never touches a row a person owns.
 */
function claimStatement(root: Root, reach: "no owner" | "no person"): string {
	const subject = subjectExpression(root);
	const empty = `${subject} IS NULL AND NOT (${ownerlessAllowed(root) ?? "1 = 0"})`;
	const nobody = reach === "no person" ? ` OR (${subject} IS NOT NULL AND ${subject} NOT IN (SELECT subject_id FROM people))` : "";
	const where = `((${empty})${nobody})${claimableShape(root)}${root.live ? ` AND ${root.live}` : ""}`;
	if (typeof root.subject === "string") {
		return `UPDATE ${root.table} SET ${root.subject} = ? WHERE ${where}`;
	}
	// The one root that keeps its owner inside a JSON document: an app registration's issuer.
	// JSON null (or a missing document) cannot take a key, and `jsonb_set` / `json_set` would leave it as it
	// was: the claim would report success and the check would keep failing. Start from `{}`. The where clause
	// (claimableShape) lets only objects and null through, so no other document is replaced.
	const set = isPostgresStorageBackend()
		? `metadata_json = jsonb_set(CASE WHEN jsonb_typeof(metadata_json::jsonb) = 'object' THEN metadata_json::jsonb ELSE '{}'::jsonb END, '{issuer_subject_id}', to_jsonb(?::text))`
		: `metadata_json = json_set(CASE WHEN json_type(metadata_json) = 'object' THEN metadata_json ELSE '{}' END, '$.issuer_subject_id', ?)`;
	return `UPDATE ${root.table} SET ${set} WHERE ${where}`;
}

/**
 * Records whose data source row is gone (removed before this server had people) belong to no one, and the check
 * counts them. Give each such source back a row under its old id, owned by the admin and already removed
 * (revoked), as a removed connection whose records are kept: it never syncs and reads as not connected. The
 * records themselves are not touched. A source whose connector is no longer installed is left, and still counted.
 */
async function adoptRecordsWithoutSource(tx: FenceTransaction, adminSubject: string): Promise<number> {
	const at = new Date().toISOString();
	// One statement: the connection ids records name, found one index probe at a time (as DISTINCT_RECORD_SOURCES),
	// keep those with no connection row and an installed connector, and write each one row, owned by the admin.
	return await tx.exec(
		`WITH RECURSIVE ids(id) AS (
		   SELECT min(connector_instance_id) FROM records
		   UNION ALL
		   SELECT (SELECT min(connector_instance_id) FROM records WHERE connector_instance_id > ids.id) FROM ids WHERE ids.id IS NOT NULL
		 ),
		 gone(id, connector_id) AS (
		   SELECT ids.id, (SELECT r.connector_id FROM records r JOIN connectors k ON k.connector_id = r.connector_id
		                    WHERE r.connector_instance_id = ids.id LIMIT 1)
		     FROM ids
		    WHERE ids.id IS NOT NULL
		      AND NOT EXISTS (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = ids.id)
		 )
		 INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
		   source_binding_key, source_binding_json, created_at, updated_at, revoked_at)
		 SELECT gone.id, ?, gone.connector_id, gone.connector_id, 'revoked', 'account', 'removed:' || gone.id, '{}', ?, ?, ?
		   FROM gone WHERE gone.connector_id IS NOT NULL`,
		[adminSubject, at, at, at],
	);
}

/**
 * "Make them mine": on a server that has only ever had one person, what the check finds that is not theirs can
 * only be theirs: rows under an owner id that names no person (saved before their sign-in was set up), and
 * records whose data source row is gone. Rows with no owner at all the check has already taken. One transaction
 * that excludes every other writer of the tables the check reads. It re-checks inside the transaction that the
 * caller is an active admin and the server has only ever had them, sets the owner only on those rows, and
 * deletes nothing and changes no record. Running it again changes nothing. It refuses on a server that has ever
 * had a second person or has already allowed inviting.
 *
 * TODO(person-scope): annotate with `scope: SystemScope` and a purpose once server/person-scope.ts
 * lands on this branch (people-scope/person-scope-1204). It is an install-wide write by design.
 */
export async function claimUnassigned(people: PeopleStore, adminSubject: string, checked: CheckedNames): Promise<ClaimOutcome> {
	return await people.withPeopleWriteFence(OWNERSHIP_TABLES, async (tx): Promise<ClaimOutcome> => {
		const actor = await tx.query<{ name: string | null; sign_in_name: string | null }>(
			"SELECT name, sign_in_name FROM people WHERE subject_id = ? AND is_admin = 1 AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL",
			[adminSubject],
		);
		if (actor.length === 0) return { kind: "forbidden" };
		if (!actor[0]?.sign_in_name) return { kind: "check_required" };
		const everyone = await countRow(tx, "SELECT COUNT(*) AS n FROM people WHERE purged_at IS NULL", []);
		if (everyone !== 1) return { kind: "several_people" };
		// Exactly one person now is not enough: if another person ever joined and was removed or purged, the rows
		// with no owner may be theirs. Only a server that has only ever had this one person, and has not yet
		// allowed inviting, can say they are the admin's.
		const everHad = await countRow(tx, FIRST_OWNER_ONLY, []);
		const marked = (await tx.query<{ inviting_allowed_at: number | string | null }>("SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1"))[0]?.inviting_allowed_at;
		if (everHad !== 1 || (marked !== null && marked !== undefined)) return { kind: "not_first_owner" };
		// The names the caller checked must still be the stored ones: a page that is out of date must check again.
		const storedName = actor[0]?.name ?? "";
		const storedSignIn = actor[0]?.sign_in_name ?? "";
		if (storedName !== checked.displayName || storedSignIn !== checked.signInName) {
			return { displayName: storedName, kind: "names_changed", signInName: storedSignIn };
		}
		let claimed = 0;
		for (const root of ROOTS) {
			claimed += await tx.exec(claimStatement(root, "no person"), [adminSubject]);
		}
		claimed += await adoptRecordsWithoutSource(tx, adminSubject);
		// The check runs again inside the same locked step, under the names just compared: no other page can
		// change them, or pass the check, between the claim and its result. Nothing here writes a name.
		const ownership = await checkOwnership(tx, adminSubject);
		if (ownership.passed) {
			const now = nowSeconds();
			await tx.exec(MARK_INVITING_ALLOWED, [now, now]);
		}
		return {
			// What is still left could not be made theirs by this press, so it is not offered again.
			claimOffered: false,
			claimed,
			displayName: storedName,
			invitingAllowed: ownership.passed,
			kind: "claimed",
			ownership,
			signInName: storedSignIn,
		};
	});
}
