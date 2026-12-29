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
import { RECOVERED_FRAGMENT_BINDING } from "./recovered-fragment.ts";
import { personDisplayName, sqlAll, withSqlitePeopleFence, type SqliteFenceTransaction } from "./stores/people-store.ts";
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
/** The kinds a person knows, in the order the before-invite panel names them. */
export const PERSON_KINDS = ["data source", "app", "script or tool", "device", "schedule", "other"] as const;
export type PersonKind = (typeof PERSON_KINDS)[number];

export interface Root {
	/** What the admin reads in the summary. */
	readonly noun: string;
	/** The kind a person knows this row as, on the before-invite panel. */
	readonly kind: Exclude<PersonKind, "schedule">;
	/**
	 * What one thing is, when rows of several roots can be the same thing (a data source and its credentials are
	 * one data source; an app's approval and its registration are one app). Rows with the same value, across the
	 * roots of one kind, are counted once. Without it, each row is its own thing.
	 */
	readonly thing?: string;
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
	{ kind: "data source", noun: "sources", subject: "owner_subject_id", table: "connector_instances", thing: "connector_instance_id" },
	{ kind: "data source", noun: "source settings", subject: "owner_subject_id", table: "connector_instance_groups", thing: "connector_instance_id" },
	{ kind: "data source", noun: "source credentials", subject: "owner_subject_id", table: "connector_instance_credentials", thing: "connector_instance_id" },
	{ distinct: "client_id", kind: "app", noun: "apps", subject: "subject_id", table: "grants", thing: "client_id" },
	// A hosted description of an app the person wrote: its own thing, not an app's registration.
	{ kind: "app", noun: "client metadata documents", subject: "owner_subject_id", table: "cimd_client_documents", thing: "'document:' || document_id" },
	{ kind: "app", noun: "app packages", subject: "subject_id", table: "grant_packages", thing: "client_id" },
	{
		kind: "app",
		thing: "client_id",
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
	{ kind: "script or tool", live: "revoked = FALSE", noun: "tokens", subject: "subject_id", table: "tokens" },
	{ kind: "app", live: "status = 'active'", noun: "refresh tokens", subject: "subject_id", table: "oauth_refresh_tokens", thing: "client_id" },
	{ kind: "device", live: "revoked_at IS NULL", noun: "sign-ins", subject: "subject_id", table: "owner_sessions" },
	{ kind: "device", noun: "device approvals", ownerlessOk: "status = 'pending'", subject: "subject_id", table: "owner_device_auth" },
	{ kind: "other", live: "status = 'pending'", noun: "consent requests", subject: "owner_subject_id", table: "consent_challenges" },
	{ kind: "other", live: "status = 'pending'", noun: "pending consents", ownerlessOk: "status = 'pending'", subject: "subject_id", table: "pending_consents" },
	{ kind: "device", live: "revoked_at IS NULL", noun: "collectors", subject: "owner_subject_id", table: "device_exporters" },
	{ kind: "device", live: "status = 'pending'", noun: "collector enrollments", subject: "owner_subject_id", table: "device_enrollment_codes" },
	{ kind: "other", noun: "webhooks", subject: "subject_id", table: "client_event_subscriptions" },
	{ kind: "device", live: "revoked_at IS NULL", noun: "alerts", subject: "owner_subject_id", table: "web_push_subscriptions" },
	// A person's imports and their own Home choices are theirs; an admin gets no view of either.
	{ kind: "other", noun: "imports", subject: "owner_subject_id", table: "manual_import_sets" },
	{ kind: "other", noun: "Home choices", subject: "owner_subject_id", table: "owner_show_on_today_preferences" },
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
	connector_schedules: "owner_assisted is a yes/no choice. SCHEDULE_ROOT checks ownership through the source, so the choice follows a claim",
	manual_upload_artifacts: "scoped by connector_instance_id, which is a source (checked)",
	oauth_authorization_codes: "issuer is the sign-in server address the app discovered, not a person; the code's person is its grant's (checked)",
	owner_device_code_guesses: "a wrong-code counter for one person's device approvals; it holds no data the upgrade moves",
	pairwise_as_instance_authority: "derived from grants (checked)",
	pairwise_as_instance_authority_versions: "derived from grants (checked)",
	pairwise_identity_deployment: "issuer is the server",
	pairwise_identity_handles: "derived from grants (checked)",
	pairwise_identity_issuer_migrations: "issuer is the server",
	pairwise_identity_legacy_backfills: "issuer is the server",
	pairwise_identity_root_keys: "issuer is the server",
	pairwise_trusted_client_sectors: "issuer is the server",
	pdpp_lifecycle_credential_grants: "derived from grants (checked)",
	pdpp_lifecycle_credentials: "digests of tokens issued for grants (checked)",
	pdpp_lifecycle_grants: "derived from grants (checked); grants.subject_id is never empty, so a claim changes no row it copies",
	pdpp_lifecycle_recovery_codes: "one-use codes a signed-in person approved for their own app; grants no data",
	pdpp_lifecycle_retained_reports: "what an app reported about a grant (checked)",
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

/**
 * Connection ids that have records, and the connector of one record under each, found with index probes per id
 * instead of reading every record. The ORDER BY on the per-id lookup follows the unique
 * (connector_instance_id, stream, record_key) index: with LIMIT 1 alone, PostgreSQL's generic plan scans the whole
 * table for a connection whose rows sit late in it (over 90 s on ten million records, where this takes 36 ms).
 */
export const DISTINCT_RECORD_SOURCES = `
  WITH RECURSIVE ids(id) AS (
    SELECT min(connector_instance_id) FROM records
    UNION ALL
    SELECT (SELECT min(connector_instance_id) FROM records WHERE connector_instance_id > ids.id)
      FROM ids WHERE ids.id IS NOT NULL
  )
  SELECT id, (SELECT connector_id FROM records WHERE records.connector_instance_id = ids.id
      ORDER BY connector_instance_id, stream, record_key LIMIT 1) AS connector_id
    FROM ids WHERE id IS NOT NULL`;

interface RecordSource {
	readonly id: string;
	readonly connector_id: string | null;
}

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
	const sources = await tx.query<SourceOwner>(SOURCE_OWNERS);
	const withRecords = await tx.query<RecordSource>(DISTINCT_RECORD_SOURCES);
	return ownershipResult(counts, unowned, recordSources(sources, withRecords, adminSubject), claimable);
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
	const sources = tx.query<SourceOwner>(SOURCE_OWNERS);
	const withRecords = tx.query<RecordSource>(DISTINCT_RECORD_SOURCES);
	return ownershipResult(counts, unowned, recordSources(sources, withRecords, adminSubject), claimable);
}

interface SourceOwner {
	readonly connector_instance_id: string;
	readonly owner_subject_id: string;
}

/** Every connection and its owner: the check needs which ones are the admin's and which ones exist at all. */
const SOURCE_OWNERS = "SELECT connector_instance_id, owner_subject_id FROM connector_instances";

/** How many of the connection ids records name are not the admin's. */
function recordSources(
	sources: readonly SourceOwner[],
	withRecords: readonly RecordSource[],
	adminSubject: string,
): number {
	const owners = new Map(sources.map((row) => [row.connector_instance_id, row.owner_subject_id]));
	return withRecords.filter((row) => owners.get(row.id) !== adminSubject).length;
}

function ownershipResult(
	counts: Record<string, number>,
	unowned: Record<string, number>,
	strayRecordSources: number,
	claimable: number,
): OwnershipCheck {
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
	/**
	 * What the check made the admin's before it answered, on a server that has only ever had them (FIRST_OWNER_ONLY):
	 * rows with no owner, and a recovered fragment for each removed data source whose records remain.
	 */
	readonly claimed: number;
	/**
	 * "Make them mine" is offered: the check did not pass, the server has only ever had this person (FIRST_OWNER_ONLY,
	 * as claimUnassigned reads it), and the claim would move something (`claimPlan` is not empty). All read in the
	 * same locked step as the check.
	 */
	readonly claimOffered: boolean;
	/** What the button would move, for the panel; null when it is not offered. */
	readonly claimPlan: ClaimPlan | null;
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
	/**
	 * Save `displayName` only while the admin still has no name of their own: the page asked for one because it
	 * showed none, and a name chosen since, in another tab, stays. The answer then carries the stored name.
	 */
	readonly onlyIfUnnamed?: boolean;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Save the name the check was sent, twice as a parameter. A value that is exactly the linked service's latest
 * name (the page prefilled it and the admin left it) stays the service's (`provider`), so it keeps following
 * the service; anything else is the admin's own (`typed`).
 */
const SAVE_CHECKED_NAME = `UPDATE people SET name = ?, name_source = CASE WHEN EXISTS (
	SELECT 1 FROM people_oidc_identities i
	JOIN people_oidc_config c ON c.slot = 'active' AND c.issuer = i.issuer AND c.client_id = i.client_id
	WHERE i.person_id = people.person_id AND i.name = ?
) THEN 'provider' ELSE 'typed' END WHERE subject_id = ?`;
/** No name of their own: what personDisplayName reads as none, the install's placeholder. */
const ONLY_WHILE_UNNAMED = " AND name_source = 'default'";
const READ_STORED_NAME = "SELECT name, name_source FROM people WHERE subject_id = ?";
type StoredName = { name: string | null; name_source: PersonRecord["nameSource"] };
/** The admin's own name as stored, or "" while they have none. */
const storedName = (row: StoredName | undefined) => (row ? (personDisplayName({ name: row.name ?? "", nameSource: row.name_source }) ?? "") : "");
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
				return { claimOffered: false, claimPlan: null, claimed: 0, displayName: actor.name ?? "", invitingAllowed: true, kind: "ok", ownership: null, signInName };
			}
			if (actor.sign_in_name !== signInName) {
				if (tx.query("SELECT 1 AS n FROM people WHERE sign_in_name = ? AND subject_id <> ?", [signInName, admin.subjectId]).length) return { kind: "name_taken" };
				tx.exec("UPDATE people SET sign_in_name = ? WHERE subject_id = ?", [signInName, admin.subjectId]);
			}
			if (options.displayName) tx.exec(SAVE_CHECKED_NAME + (options.onlyIfUnnamed ? ONLY_WHILE_UNNAMED : ""), [options.displayName, options.displayName, admin.subjectId]);
			let ownership = checkOwnershipSqlite(tx, admin.subjectId);
			let claimed = 0;
			const firstOwnerOnly = Number(tx.query<{ n: number }>(FIRST_OWNER_ONLY)[0]?.n) === 1;
			if (!ownership.passed && firstOwnerOnly) {
				if (ownership.claimable > 0) for (const root of ROOTS) claimed += tx.exec(claimStatement(root, "no owner"), [admin.subjectId]);
				const at = new Date().toISOString();
				for (const source of removedSourcesFrom((sql, params = []) => tx.query<Record<string, unknown>>(sql, [...params]))) {
					claimed += tx.exec(ADOPT_REMOVED_SOURCE, adoptParams(source, admin.subjectId, at));
				}
				if (claimed > 0) ownership = checkOwnershipSqlite(tx, admin.subjectId);
			}
			if (ownership.passed) {
				const now = nowSeconds();
				tx.exec(MARK_INVITING_ALLOWED, [now, now]);
			}
			const plan = !ownership.passed && firstOwnerOnly ? planFrom((sql, params = []) => tx.query<Record<string, unknown>>(sql, [...params]), admin.subjectId) : null;
			const offered = plan !== null && !planIsEmpty(plan);
			const named = tx.query<StoredName>(READ_STORED_NAME, [admin.subjectId])[0];
			return { claimOffered: offered, claimPlan: offered ? plan : null, claimed, displayName: options.onlyIfUnnamed ? storedName(named) : options.displayName || (actor.name ?? ""), invitingAllowed: ownership.passed, kind: "ok", ownership, signInName };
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
			return { claimOffered: false, claimPlan: null, claimed: 0, displayName: stored?.name ?? "", invitingAllowed: true, kind: "ok", ownership: null, signInName } as const;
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
			await tx.exec(SAVE_CHECKED_NAME + (options.onlyIfUnnamed ? ONLY_WHILE_UNNAMED : ""), [options.displayName, options.displayName, admin.subjectId]);
		}
		await checkpoint("name_saved");
		let ownership = await checkOwnership(tx, admin.subjectId);
		let claimed = 0;
		const firstOwnerOnly = (await countRow(tx, FIRST_OWNER_ONLY, [])) === 1;
		if (!ownership.passed && firstOwnerOnly) {
			if (ownership.claimable > 0) for (const root of ROOTS) claimed += await tx.exec(claimStatement(root, "no owner"), [admin.subjectId]);
			claimed += await adoptRemovedSources(tx, admin.subjectId);
			if (claimed > 0) ownership = await checkOwnership(tx, admin.subjectId);
		}
		await checkpoint("checked");
		if (ownership.passed) {
			const now = nowSeconds();
			await tx.exec(MARK_INVITING_ALLOWED, [now, now]);
		}
		const plan = !ownership.passed && firstOwnerOnly ? await readPlan(tx, admin.subjectId) : null;
		const offered = plan !== null && !planIsEmpty(plan);
		const named = options.onlyIfUnnamed ? (await tx.query<StoredName>(READ_STORED_NAME, [admin.subjectId]))[0] : undefined;
		return {
			claimOffered: offered,
			claimPlan: offered ? plan : null,
			claimed,
			displayName: options.onlyIfUnnamed ? storedName(named) : options.displayName || (stored?.name ?? ""),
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
function claimWhere(root: Root, reach: "no owner" | "no person"): string {
	const subject = subjectExpression(root);
	const empty = `${subject} IS NULL AND NOT (${ownerlessAllowed(root) ?? "1 = 0"})`;
	const nobody = reach === "no person" ? ` OR (${subject} IS NOT NULL AND ${subject} NOT IN (SELECT subject_id FROM people))` : "";
	return `((${empty})${nobody})${claimableShape(root)}${root.live ? ` AND ${root.live}` : ""}`;
}

function claimStatement(root: Root, reach: "no owner" | "no person"): string {
	const where = claimWhere(root, reach);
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
 * What "Make them mine" would move, read under the fence it runs in: exactly the rows its statements write
 * (claimWhere, "no person"). The panel says this and nothing else, and the button is offered only when it is not
 * empty.
 */
export interface ClaimPlan {
	/** Distinct things by the kind a person knows (see Root.thing): what the panel counts. */
	readonly counts: Readonly<Record<PersonKind, number>>;
}

const INSTALLED_CONNECTORS = "SELECT connector_id FROM connectors";
/** Connections their owner deleted: the id stays in a tombstone so nothing gives the connection back. */
const DELETED_SOURCES = "SELECT connector_instance_id, owner_subject_id FROM connector_instance_tombstones";
/** Each schedule whose data source is not the admin's: it moves with its data source. */
const PLAN_SCHEDULES_NOT_MINE = `SELECT s.connector_instance_id FROM connector_schedules s WHERE NOT EXISTS
  (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = s.connector_instance_id AND c.owner_subject_id = ?)`;

function planStatement(root: Root): string {
	const where = claimWhere(root, "no person");
	return root.thing
		? `SELECT DISTINCT ${root.thing} AS thing FROM ${root.table} WHERE ${where}`
		: `SELECT COUNT(*) AS n FROM ${root.table} WHERE ${where}`;
}

export type PlanRead = (sql: string, params?: readonly unknown[]) => readonly Record<string, unknown>[];

/** The plan from what one store read; the reads are the same on both stores. */
function planFrom(read: PlanRead, adminSubject: string): ClaimPlan {
	const things = new Map<PersonKind, Set<string>>(PERSON_KINDS.map((kind) => [kind, new Set<string>()]));
	const rows: Record<PersonKind, number> = { app: 0, "data source": 0, device: 0, other: 0, schedule: 0, "script or tool": 0 };
	for (const root of ROOTS) {
		const answer = read(planStatement(root));
		if (root.thing) for (const row of answer) things.get(root.kind)?.add(String(row.thing));
		else rows[root.kind] += Number(answer[0]?.n ?? 0);
	}
	const moving = things.get("data source") ?? new Set<string>();
	rows.schedule = read(PLAN_SCHEDULES_NOT_MINE, [adminSubject]).filter((row) => moving.has(String(row.connector_instance_id))).length;
	const counts = Object.fromEntries(PERSON_KINDS.map((kind) => [kind, (things.get(kind)?.size ?? 0) + rows[kind]])) as Record<PersonKind, number>;
	return { counts };
}

export function planIsEmpty(plan: ClaimPlan): boolean {
	return PERSON_KINDS.every((kind) => plan.counts[kind] === 0);
}

/** The plan inside an asynchronous fence: the same reads, gathered first, then combined. */
async function readPlan(tx: FenceTransaction, adminSubject: string): Promise<ClaimPlan> {
	const answers = new Map<string, readonly Record<string, unknown>[]>();
	const statements: [string, readonly unknown[]][] = [
		...ROOTS.map((root): [string, readonly unknown[]] => [planStatement(root), []]),
		[PLAN_SCHEDULES_NOT_MINE, [adminSubject]],
	];
	for (const [sql, params] of statements) answers.set(sql, await tx.query<Record<string, unknown>>(sql, [...params]));
	return planFrom((sql) => answers.get(sql) ?? [], adminSubject);
}

/** A data source whose row is gone while its records remain, under a connector that is still installed. */
interface RemovedSource {
	readonly id: string;
	readonly connectorId: string;
}

/**
 * The data sources records name that have no row, found with one index probe per id (DISTINCT_RECORD_SOURCES),
 * never by reading the records. Left out: a source whose connector is not installed (a connection's connector must
 * exist), and one its owner deleted (a tombstone holds its id: giving it a row back would undo the deletion). The
 * check still names the records of both.
 */
export function removedSourcesFrom(read: PlanRead): RemovedSource[] {
	const rows = new Set(read(SOURCE_OWNERS).map((row) => String(row.connector_instance_id)));
	const deleted = new Set(read(DELETED_SOURCES).map((row) => String(row.connector_instance_id)));
	const installed = new Set(read(INSTALLED_CONNECTORS).map((row) => String(row.connector_id)));
	return read(DISTINCT_RECORD_SOURCES)
		.map((row) => ({ connectorId: row.connector_id == null ? "" : String(row.connector_id), id: String(row.id) }))
		.filter((source) => !rows.has(source.id) && !deleted.has(source.id) && installed.has(source.connectorId));
}

/**
 * Give a removed data source back a row under its old id, owned by the admin: a recovered fragment
 * (server/recovered-fragment.ts), paused, which Sources shows as saved from a data source that was removed and which
 * no path can make collect again. It writes the fragment's shape and its owner and nothing else: no record is read
 * or changed (soft-deleted ones included), and a row that exists already is left as it is, so running it again
 * changes nothing.
 */
const ADOPT_REMOVED_SOURCE = `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
    source_kind, source_binding_key, source_binding_json, created_at, updated_at)
  VALUES(?, ?, ?, ?, 'paused', 'account', ?, ?, ?, ?) ON CONFLICT DO NOTHING`;

function adoptParams(source: RemovedSource, adminSubject: string, at: string): unknown[] {
	return [source.id, adminSubject, source.connectorId, source.connectorId, `removed:${source.id}`, JSON.stringify(RECOVERED_FRAGMENT_BINDING), at, at];
}

/** The automatic claim's second half, inside the asynchronous fence. */
async function adoptRemovedSources(tx: FenceTransaction, adminSubject: string): Promise<number> {
	const answers = new Map<string, readonly Record<string, unknown>[]>();
	for (const sql of [SOURCE_OWNERS, DELETED_SOURCES, INSTALLED_CONNECTORS, DISTINCT_RECORD_SOURCES]) answers.set(sql, await tx.query<Record<string, unknown>>(sql));
	const at = new Date().toISOString();
	let adopted = 0;
	for (const source of removedSourcesFrom((sql) => answers.get(sql) ?? [])) adopted += await tx.exec(ADOPT_REMOVED_SOURCE, adoptParams(source, adminSubject, at));
	return adopted;
}

/**
 * Before the first invitation is accepted: on a server that has only ever had one person, give that person what the
 * before-invite check gives them on its own (rows with no owner, data sources removed with their records kept),
 * under the same fence and by the same statements. The check may have passed long before (an invitation can wait
 * days), and a data source row lost since then leaves records only the one-person reading rule shows. That rule ends
 * when a second person exists, so this runs first, while the records are still provably the one person's. With two
 * or more people rows it writes nothing: never assign an owner once ownership is uncertain. Running it again changes
 * nothing. Called (settleBeforeFirstMemberOf in stores/people-store.ts) before every way to join: password
 * invitation, invitation through the service, rule join.
 */
export async function settleBeforeFirstMember(people: PeopleStore): Promise<number> {
	return await people.withPeopleWriteFence(OWNERSHIP_TABLES, async (tx) => {
		const everyone = await tx.query<{ subject_id: string; is_admin: number | boolean }>("SELECT subject_id, is_admin FROM people");
		const only = everyone.length === 1 ? everyone[0] : undefined;
		if (!(only && Number(only.is_admin) === 1)) return 0;
		let claimed = 0;
		for (const root of ROOTS) claimed += await tx.exec(claimStatement(root, "no owner"), [only.subject_id]);
		claimed += await adoptRemovedSources(tx, only.subject_id);
		return claimed;
	});
}

/**
 * "Make them mine": on a server that has only ever had one person, what the check finds that is not theirs can
 * only be theirs: rows under an owner id that names no person (saved before their sign-in was set up). Rows with
 * no owner at all, and data sources removed with their records kept, the check has already taken. One transaction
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
		// The statements the check's plan was read with (claimWhere, "no person"): they write exactly what it counted.
		let claimed = 0;
		for (const root of ROOTS) {
			claimed += await tx.exec(claimStatement(root, "no person"), [adminSubject]);
		}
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
			claimPlan: null,
			claimed,
			displayName: storedName,
			invitingAllowed: ownership.passed,
			kind: "claimed",
			ownership,
			signInName: storedSignIn,
		};
	});
}
