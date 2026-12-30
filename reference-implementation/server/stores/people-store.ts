// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The people who sign in to this install, on SQLite and PostgreSQL.
 *
 * A person owns one `subject_id`; sources, grants, tokens and sessions hang
 * off it. The install owner from before several people existed becomes person
 * #1 and keeps their existing subject (`adoptInstallOwner`), so nothing they
 * already own changes hands. Password verifiers live in `people.verifier_json`
 * and are read and written through `owner-password-verifier-store.ts`.
 */

import { lockPersonAccessExclusive } from "../access-keys.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { PERSON_REMOVAL_RETENTION_DAYS } from "@pdpp/display/person-removal";
import type { PoolClient, QueryResultRow } from "pg";
import { getDb } from "../db.ts";
import { type PersonScope, requirePersonScope, requireSystemScope, type SystemScope } from "../person-scope.ts";
import { type FenceBudget, FenceDeadlineReached, runFenceAttempts } from "../people-fence-retry.ts";
import { runFenceOnClient } from "../people-fence-transaction.ts";
import type { OwnerPasswordVerifier } from "../owner-password-verifier.ts";
import { parseOwnerPasswordVerifier } from "../owner-password-verifier.ts";
import { decideArrival, type GroupsEvidence, groupsUnder } from "../people-admission.ts";
import {
	getPostgresPool,
	isPostgresStorageBackend,
	postgresQuery,
	withPostgresSnapshotRead,
	withPostgresTransaction,
} from "../postgres-storage.ts";
import {
	ADMISSION_SQL,
	type AdmissionRow,
	admissionFromRow,
	ARRIVAL_LINK_SQL,
	type ArrivalLinkRow,
	arrivalFromRows,
	isoNow,
	NOT_LET_BACK_SQL,
	storedGroups,
	UPSERT_LAST_GROUPS_SQL,
} from "./people-admission-sql.ts";
import { EMPTY_UNMEASURED_CONNECTION_SQL } from "./retained-size-predicates.ts";
import { BY_OWNER_COLUMN } from "../person-scope-tables.ts";

/** The name an adopted install owner carries until they choose one. */
export const PLACEHOLDER_ADMIN_NAME = "Admin";

type ChosenNameSource = "invite" | "provider" | "typed";
type NameSource = "default" | ChosenNameSource;

export function personDisplayName(person: Pick<PersonRecord, "name" | "nameSource">): string | null {
	return person.nameSource === "default" ? null : person.name;
}

/**
 * THE NAME RULE for a name a person or an admin types (an invitation's name, a name typed while joining, "Your name"):
 * surrounding spaces are dropped, and 1 to 100 characters remain. Null when the typed text breaks the rule.
 */
export function personNameFromInput(typed: string): string | null {
	const name = typed.trim();
	return name.length >= 1 && name.length <= 100 ? name : null;
}

/** What a person is told when a typed name breaks the name rule. */
export const INVALID_PERSON_NAME_MESSAGE = "Enter a name of 1 to 100 characters.";

/** What a sign-in name may be: lowercase, 2 to 32 characters, starting with a letter or digit. */
export const SIGN_IN_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

/**
 * THE RULE for who the password page can let in, kept in one place so the
 * sign-in path and the check made before the provider is turned off cannot
 * drift apart. With one person, the page finds them whatever was typed. From
 * two people on, it finds only the person whose sign-in name was typed, so a
 * person with no sign-in name cannot be found at all.
 */
export function signInNameRequiredFor(peopleCount: number): boolean {
	return peopleCount > 1;
}

export function foundAtPasswordSignIn(person: { readonly signInName: string | null }, peopleCount: number): boolean {
	return !signInNameRequiredFor(peopleCount) || person.signInName !== null;
}

/** Can this person sign in with a password of their own right now? Not for the install owner's environment password. */
export function canSignInWithPassword(
	person: { readonly hasVerifier: boolean; readonly signInName: string | null },
	peopleCount: number,
): boolean {
	return person.hasVerifier && foundAtPasswordSignIn(person, peopleCount);
}

export interface PersonRecord {
	readonly createdAt: number;
	readonly hasRecoveryCode: boolean;
	/** True when the person has their own password verifier. False means the install's environment password is theirs. */
	readonly hasVerifier: boolean;
	readonly isAdmin: boolean;
	readonly lastSignedInAt: number | null;
	readonly name: string;
	/** Where the name came from: `default` is the placeholder an install's first person starts with. */
	readonly nameSource: NameSource;
	readonly personId: string;
	readonly pausedAt: number | null;
	readonly purgedAt: number | null;
	/** Set when the person was removed. A removed person cannot sign in and their sessions are refused. */
	readonly removedAt: number | null;
	readonly signInName: string | null;
	readonly subjectId: string;
}

interface PersonRow {
	created_at: number | string;
	has_recovery_code: number | boolean;
	has_verifier: number | boolean;
	is_admin: number | string;
	last_signed_in_at: number | string | null;
	name: string;
	name_source: NameSource;
	person_id: string;
	paused_at: number | string | null;
	purged_at: number | string | null;
	removed_at: number | string | null;
	sign_in_name: string | null;
	subject_id: string;
}

const PERSON_COLUMNS = `person_id, subject_id, name, name_source, sign_in_name, is_admin, created_at, last_signed_in_at, removed_at, paused_at, purged_at,
  (verifier_json IS NOT NULL) AS has_verifier, (recovery_code_hash IS NOT NULL) AS has_recovery_code`;

function toPerson(row: PersonRow): PersonRecord {
	return {
		createdAt: Number(row.created_at),
		hasRecoveryCode: Boolean(row.has_recovery_code),
		hasVerifier: Boolean(row.has_verifier),
		isAdmin: Number(row.is_admin) === 1,
		lastSignedInAt:
			row.last_signed_in_at === null ? null : Number(row.last_signed_in_at),
		name: row.name,
		nameSource: row.name_source,
		personId: row.person_id,
		pausedAt: row.paused_at === null ? null : Number(row.paused_at),
		purgedAt: row.purged_at === null ? null : Number(row.purged_at),
		removedAt: row.removed_at === null ? null : Number(row.removed_at),
		signInName: row.sign_in_name,
		subjectId: row.subject_id,
	};
}

/** SQL is written with `?` placeholders; PostgreSQL wants `$n`. */
export function forPostgres(sql: string): string {
	let index = 0;
	return sql.replace(/\?/gu, () => `$${++index}`);
}

/** Run a read on whichever backend is active; `?` placeholders. */
export async function sqlAll<T extends QueryResultRow>(
	sql: string,
	params: readonly unknown[] = [],
): Promise<T[]> {
	if (isPostgresStorageBackend()) {
		return (await postgresQuery<T>(forPostgres(sql), [...params])).rows;
	}
	return getDb()
		.prepare(sql)
		.all<T>(...params);
}

/**
 * A person's size is the sum of their connections' last full measurements, and only once every one of their
 * connections has one: a sum over just the measured ones would be a misleading partial number. The mutable
 * read-model columns can move independently (or hold only a first delta), so they are not used here. A connection
 * that holds nothing and a person with no connection store nothing: a known 0, not "never measured", so adding an
 * empty source keeps the person's size without a pass.
 */
function peopleRetainedBytesSql(personOnly: boolean): string {
	return `SELECT ci.owner_subject_id AS subject_id,
            CASE WHEN COUNT(*) = SUM(CASE WHEN r.measured_at IS NOT NULL OR (${EMPTY_UNMEASURED_CONNECTION_SQL}) THEN 1 ELSE 0 END)
                 THEN COALESCE(SUM(r.measured_bytes), 0) END AS measured_bytes,
             MIN(r.measured_at) AS measured_at
       FROM connector_instances ci
       LEFT JOIN retained_size_connection r ON r.connector_instance_id = ci.connector_instance_id
       WHERE ci.owner_subject_id IS NOT NULL${personOnly ? " AND ci.owner_subject_id = ?" : ""}
       GROUP BY ci.owner_subject_id
     UNION ALL
      SELECT p.subject_id AS subject_id, 0 AS measured_bytes, NULL AS measured_at
       FROM people p
      WHERE NOT EXISTS (SELECT 1 FROM connector_instances c WHERE c.owner_subject_id = p.subject_id)${personOnly ? " AND p.subject_id = ?" : ""}`;
}

type PeopleRetainedBytesRow = { subject_id: string; measured_bytes: number | string | null; measured_at: string | Date | null };

function storageObservationDate(at: string | Date | null | undefined): string | undefined {
  const ms = at instanceof Date ? at.getTime() : typeof at === "string" ? Date.parse(at) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function measuredAtByPerson(rows: readonly PeopleRetainedBytesRow[]): Map<string, string | undefined> {
  return new Map(rows.map((row) => [row.subject_id, row.measured_bytes == null ? undefined : storageObservationDate(row.measured_at)]));
}

function toPeopleRetainedBytes(rows: readonly PeopleRetainedBytesRow[]): Map<string, number | null> {
	return new Map(rows.map((row) => [
		row.subject_id, row.measured_bytes == null ? null : Number(row.measured_bytes),
	]));
}

export async function listPeopleRetainedBytes(scope: SystemScope): Promise<Map<string, number | null>> {
	requireSystemScope(scope);
	return toPeopleRetainedBytes(await sqlAll<PeopleRetainedBytesRow>(peopleRetainedBytesSql(false)));
}

export async function listPersonRetainedBytes(scope: PersonScope): Promise<Map<string, number | null>> {
	const { personId } = requirePersonScope(scope);
	return toPeopleRetainedBytes(await sqlAll<PeopleRetainedBytesRow>(peopleRetainedBytesSql(true), [personId, personId]));
}

type ServerStorageFiguresRow = {
	stored_bytes: number | string | null;
	measured_at: string | Date | null;
	counted_without_person: boolean | number;
	uncounted_without_source: boolean | number;
};

type ServerStorageFigures = {
	serverStorageBytes: number | null;
	serverMeasuredAt?: string;
	countedWithoutPerson: boolean;
	uncountedWithoutSource: boolean;
};

const STORED_RECORD_BYTES_SQL = `r.current_record_json_bytes + r.record_history_json_bytes + r.record_rejection_payload_bytes`;
const STORED_BYTES_SQL = `${STORED_RECORD_BYTES_SQL} + r.blob_owned_bytes`;
// A blob is already in someone's size if one of their sources binds it, regardless of which source stored it.
// Check owned blobs by source and bindings by blob; only a positive stored blob can make the notice true.
// An unmatched record key is either the first record key, or the first key strictly past a known source.
// Seek the covering records index (connector_instance_id first) at most once per known source, plus its first key.
// This avoids walking every record to prove the usual case: no uncounted data.
const SERVER_STORAGE_FIGURES_SQL =
	`WITH totals AS (
       SELECT CASE WHEN COUNT(*) = COALESCE(SUM(CASE WHEN (r.measured_at IS NOT NULL AND r.dirty = 0) OR (${EMPTY_UNMEASURED_CONNECTION_SQL}) THEN 1 ELSE 0 END), 0)
                   THEN COALESCE(SUM(${STORED_BYTES_SQL}), 0) END AS stored_bytes,
              MIN(r.measured_at) AS measured_at
         FROM connector_instances ci
         LEFT JOIN retained_size_connection r ON r.connector_instance_id = ci.connector_instance_id
        WHERE ci.owner_subject_id IS NOT NULL
     )
     SELECT totals.stored_bytes, totals.measured_at,
            CASE WHEN totals.stored_bytes IS NULL THEN FALSE ELSE EXISTS (
              SELECT 1
                FROM connector_instances ci
                JOIN retained_size_connection r ON r.connector_instance_id = ci.connector_instance_id
               WHERE ci.owner_subject_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM people p WHERE p.subject_id = ci.owner_subject_id AND p.purged_at IS NULL)
                 AND (
                   (${STORED_RECORD_BYTES_SQL}) > 0
                   OR (r.blob_owned_bytes > 0 AND EXISTS (
                     SELECT 1 FROM blobs b
                      WHERE b.connector_instance_id = ci.connector_instance_id AND b.size_bytes > 0
                        AND NOT EXISTS (
                          SELECT 1
                            FROM blob_bindings bb
                            JOIN connector_instances bc ON bc.connector_instance_id = bb.connector_instance_id
                            JOIN people bp ON bp.subject_id = bc.owner_subject_id AND bp.purged_at IS NULL
                           WHERE bb.blob_id = b.blob_id
                        )
                   ))
                 )
            ) END AS counted_without_person,
            (EXISTS (
              SELECT 1
                FROM (SELECT connector_instance_id FROM records ORDER BY connector_instance_id LIMIT 1) first_record
               WHERE NOT EXISTS (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = first_record.connector_instance_id)
            ) OR EXISTS (
              SELECT 1 FROM connector_instances source
               WHERE EXISTS (
                 SELECT 1
                   FROM (SELECT r.connector_instance_id FROM records r
                          WHERE r.connector_instance_id > source.connector_instance_id
                          ORDER BY r.connector_instance_id LIMIT 1) next_record
                  WHERE NOT EXISTS (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = next_record.connector_instance_id)
               )
            )) AS uncounted_without_source
       FROM totals`;

function toServerStorageFigures(row: ServerStorageFiguresRow | undefined): ServerStorageFigures {
	const at = row?.stored_bytes == null ? undefined : storageObservationDate(row.measured_at);
	return {
		serverStorageBytes: row?.stored_bytes == null ? null : Number(row.stored_bytes),
		...(at ? { serverMeasuredAt: at } : {}),
		countedWithoutPerson: Boolean(row?.counted_without_person),
		uncountedWithoutSource: Boolean(row?.uncounted_without_source),
	};
}

/**
 * What the server stores, each stored thing once: every connection with a recorded owner contributes its records,
 * history and rejections, plus only the blobs it stored itself (`blob_owned_bytes`). The total can include storage
 * whose recorded owner is no longer on the People roster. Content-addressed blobs can count for more than one person.
 * The total is unknown while an owned connection with data has not been measured or needs a recount. An empty source
 * counts as zero. Only the signed-in administrator's install-wide Storage read gets these facts.
 */
export async function readServerStorageFigures(scope: SystemScope): Promise<ServerStorageFigures> {
	requireSystemScope(scope);
	const [row] = await sqlAll<ServerStorageFiguresRow>(SERVER_STORAGE_FIGURES_SQL);
	return toServerStorageFigures(row);
}

/** The administrator's people and server figures must not straddle a recount commit. */
export async function readPeopleStorageSnapshot(scope: SystemScope): Promise<{
	totals: Map<string, number | null>;
	measuredAt: Map<string, string | undefined>;
	serverStorage: ServerStorageFigures;
}> {
	requireSystemScope(scope);
	const peopleSql = peopleRetainedBytesSql(false);
	if (isPostgresStorageBackend()) {
		return withPostgresSnapshotRead(async (client) => {
			const { rows } = await client.query<PeopleRetainedBytesRow>(peopleSql);
			const { rows: [server] } = await client.query<ServerStorageFiguresRow>(SERVER_STORAGE_FIGURES_SQL);
			return { totals: toPeopleRetainedBytes(rows), measuredAt: measuredAtByPerson(rows), serverStorage: toServerStorageFigures(server) };
		});
	}
	const db = getDb();
	return db.transaction(() => {
		const rows = db.prepare(peopleSql).all<PeopleRetainedBytesRow>();
		const server = db.prepare(SERVER_STORAGE_FIGURES_SQL).get<ServerStorageFiguresRow>();
		return { totals: toPeopleRetainedBytes(rows), measuredAt: measuredAtByPerson(rows), serverStorage: toServerStorageFigures(server) };
	})();
}

export async function readServerStoredBytes(scope: SystemScope): Promise<number | null> {
	return (await readServerStorageFigures(scope)).serverStorageBytes;
}

/** The fingerprint of the identity file this database was first started with, or null before the first start. */
export async function readInstanceIdentityPin(): Promise<string | null> {
	const row = (await sqlAll<{ fingerprint: string | null }>(
		"SELECT instance_identity_fingerprint AS fingerprint FROM people_install_state WHERE singleton = 1",
	))[0];
	return row?.fingerprint ?? null;
}

/**
 * Record `fingerprint`: where none is recorded yet, or where `replacing` is the one recorded. Returns
 * whether this call wrote it, so two processes starting together on one database cannot both win.
 */
export async function writeInstanceIdentityPin(fingerprint: string, replacing: string | null): Promise<boolean> {
	await sqlAll("INSERT INTO people_install_state(singleton) VALUES(1) ON CONFLICT(singleton) DO NOTHING RETURNING singleton");
	const rows = replacing === null
		? await sqlAll(
			"UPDATE people_install_state SET instance_identity_fingerprint = ? WHERE singleton = 1 AND instance_identity_fingerprint IS NULL RETURNING singleton",
			[fingerprint],
		)
		: await sqlAll(
			"UPDATE people_install_state SET instance_identity_fingerprint = ? WHERE singleton = 1 AND instance_identity_fingerprint = ? RETURNING singleton",
			[fingerprint, replacing],
		);
	return rows.length === 1;
}

/** Disabled subjects keep their data and identity, but cannot act on it. */
export async function isPersonDisabled(subjectId: string): Promise<boolean> {
	return Boolean(await first(
		"SELECT 1 FROM people WHERE subject_id = ? AND (removed_at IS NOT NULL OR paused_at IS NOT NULL)",
		[subjectId],
	));
}

/**
 * Whether the install has more than one person row (removed and paused people count: their data stays).
 * Work that has to name a person falls back to the install owner only while this is false.
 */
export async function installHasSeveralPeople(): Promise<boolean> {
	return Boolean(await first("SELECT 1 FROM people LIMIT 1 OFFSET 1"));
}

/** An admin who can act now: neither paused nor removed. A paused or removed admin keeps the role but not the standing. */
export function isLiveAdmin(person: PersonRecord | null | undefined): boolean {
	return person?.isAdmin === true && isActivePerson(person);
}

async function first<T extends QueryResultRow>(
	sql: string,
	params: readonly unknown[] = [],
): Promise<T | undefined> {
	return (await sqlAll<T>(sql, params))[0];
}

/** Runs one write and returns how many rows it changed. */
async function run(
	sql: string,
	params: readonly unknown[] = [],
): Promise<number> {
	if (isPostgresStorageBackend()) {
		return (await postgresQuery(forPostgres(sql), [...params])).rowCount ?? 0;
	}
	return getDb()
		.prepare(sql)
		.run(...params).changes;
}

/** Raised at startup when the configured owner is not the owner this install was adopted with. */
export class InstallOwnerMismatchError extends Error {
	constructor(adopted: string | null, configured: string, detail: string) {
		super(
			`${detail} This install's owner has subject "${adopted ?? "(unknown)"}" but the server is configured with "${configured}". ` +
				`Set PDPP_OWNER_SUBJECT_ID back to "${adopted ?? "(unknown)"}" and start again. ` +
				"If an admin cannot sign in, run the server command: reset-owner-password <sign-in-name>.",
		);
		this.name = "InstallOwnerMismatchError";
	}
}

/**
 * What startup does with the configured owner subject:
 * - "ready": already adopted under this subject, owner present.
 * - "record": people already exist and this subject is the admin among them,
 *   but the adoption was never written down; write it down.
 * - "insert": nobody yet: create the owner as person #1 and admin.
 * Anything else is a conflicting identity and throws.
 */
function decideAdoption(input: {
	readonly adopted: string | null;
	readonly configured: string;
	readonly ownerPresent: boolean;
	readonly peopleCount: number;
}): "insert" | "ready" | "record" {
	if (input.adopted !== null) {
		if (input.adopted !== input.configured)
			throw new InstallOwnerMismatchError(
				input.adopted,
				input.configured,
				"Refusing to start: the configured owner is not this install's owner.",
			);
		if (!input.ownerPresent)
			throw new InstallOwnerMismatchError(
				input.adopted,
				input.configured,
				"Refusing to start: this install's owner is no longer a person here.",
			);
		return "ready";
	}
	if (input.peopleCount === 0) return "insert";
	if (input.ownerPresent) return "record";
	throw new InstallOwnerMismatchError(
		null,
		input.configured,
		"Refusing to start: people exist but the configured owner is not one of them.",
	);
}

/**
* Tables whose rows name the person they belong to and that a fresh install does not have: what the install
* already holds under an owner. Each is one of the owner-column tables in person-scope-tables.ts.
*/
const INSTALL_DATA_TABLES = [
	"connector_instances",
	"connector_instance_groups",
	"grants",
	"owner_show_on_today_preferences",
] as const;

/**
* Refuses the first adoption when the install's data belongs to someone else. If the configured subject changed at
* upgrade, adopting it would give the owner an empty install and then move and delete the old password. The check
* runs before anything is written, so a refusal leaves every row as it was, and a start under the right subject
* then adopts as usual. An install with no data, or with data under the configured subject, adopts as before.
*/
function refuseInstallDataOfAnotherSubject(configured: string, dataSubjects: ReadonlySet<string>): void {
	if (dataSubjects.has(configured)) return;
	const [other] = [...dataSubjects].sort();
	if (other === undefined) return;
	throw new InstallOwnerMismatchError(
		other,
		configured,
		"Refusing to start: this install's data belongs to a different owner, so it would open empty.",
	);
}

export function newPersonId(): string {
	return `per_${randomBytes(9).toString("base64url")}`;
}

/** Steps of the owner adoption, named so a test can interrupt between them. */
export type AdoptionStep = "person_inserted" | "legacy_verifier_removed";

export interface AdoptInstallOwnerOptions {
	/** Called after each step inside the adoption transaction. Throwing aborts and rolls the whole adoption back. */
	readonly checkpoint?: (step: AdoptionStep) => void;
}

/** Reads and writes inside a fence. `?` placeholders on both backends. */
export interface FenceTransaction {
	readonly exec: (sql: string, params?: readonly unknown[]) => Promise<number>;
	readonly query: <T extends QueryResultRow>(
		sql: string,
		params?: readonly unknown[],
	) => Promise<T[]>;
}

export interface NewPerson {
	readonly isAdmin: boolean;
	readonly name: string;
	/** Where the name came from. Default: the person chose it. */
	readonly nameSource?: NameSource;
	readonly signInName: string | null;
	readonly subjectId: string;
	readonly verifier: OwnerPasswordVerifier | null;
}

// 'invite' is a name an admin typed on an invitation; 'typed' is a name the person chose.
const INSERT_PERSON = `INSERT INTO people(
	person_id, subject_id, name, name_source, sign_in_name, verifier_json, is_admin, created_at, recovery_code_hash
) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function personValues(
	personId: string,
	input: NewPerson,
	createdAt: number,
	recoveryCodeHash: string | null = null,
) {
	return [
		personId,
		input.subjectId,
		input.name,
		input.nameSource ?? "typed",
		input.signInName?.toLowerCase() ?? null,
		input.verifier ? JSON.stringify(parseOwnerPasswordVerifier(input.verifier)) : null,
		input.isAdmin ? 1 : 0,
		createdAt,
		recoveryCodeHash,
	];
}

/**
 * What setting a new password without the old one ends, on both ways back in (the recovery code here and an
 * admin's help link in people-sign-in-help.ts): every session of the person and their tokens for scripts and
 * tools. Approvals given to apps stay.
 */
export interface PasswordReset {
	readonly now: number;
	/** The person whose password was just set, from the row the same write claimed. */
	readonly subjectId: string;
}
export function passwordResetEndStatements(reset: PasswordReset): Array<[string, readonly unknown[]]> {
	return [
		["UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL", [reset.now, reset.subjectId]],
		["UPDATE tokens SET revoked = TRUE WHERE subject_id = ? AND token_kind = 'owner' AND revoked = FALSE", [reset.subjectId]],
	];
}

/** Unused help links that still work; `?` is the clock. Ended by everything that takes help away. */
export const LIVE_HELP_LINK = "used_at IS NULL AND ended_at IS NULL AND expires_at > ?";

export interface RecoverPasswordInput {
	readonly newRecoveryCodeHash: string;
	readonly newVerifier: OwnerPasswordVerifier;
	readonly personId: string;
	readonly recoveryCodeHash: string;
}

export interface PeopleStore {
	/**
	 * Make the install owner person #1, keeping `subjectId`. Idempotent and
	 * atomic: either the person exists afterwards, with the legacy verifier
	 * moved onto them, or nothing changed.
	 */
	adoptInstallOwner: (
		subjectId: string,
		options?: AdoptInstallOwnerOptions,
	) => Promise<PersonRecord>;
	count: () => Promise<number>;
	/** The subject this install was adopted with, or null before the first startup. */
	readAdoptedSubject: () => Promise<string | null>;
	createPerson: (input: NewPerson) => Promise<PersonRecord>;
	findBySignInName: (signInName: string) => Promise<PersonRecord | null>;
	findBySubject: (subjectId: string) => Promise<PersonRecord | null>;
	list: () => Promise<readonly PersonRecord[]>;
	readInvitingAllowedAt: () => Promise<number | null>;
	/**
	 * A person's own choice of name ("Your name"): stored as typed, so it is shown everywhere and a sign-in service
	 * never replaces it. False when no live person has that subject (removed, paused, purged or unknown).
	 * `name` must already pass `personNameFromInput`. With `onlyWhileSoleActivePerson` (sign-in off, where the
	 * person is the install's only active one) the same statement also requires that nobody else is active, so a
	 * second person who became active after the route chose this one stops the write.
	 */
	setOwnName: (scope: PersonScope, name: string, options?: { readonly onlyWhileSoleActivePerson?: boolean }) => Promise<boolean>;
	/**
	 * Spend the recovery code and set a new password in one step. Returns false
	 * when the code does not match (including a code already spent). Ends the
	 * person's sessions and owner tokens in the same transaction.
	 */
	recoverPassword: (input: RecoverPasswordInput) => Promise<boolean>;
	/** Whether this is the recovery code of this person, who can still act. It uses nothing up. Nobody (null) is looked up too. */
	holdsRecoveryCode: (person: PersonRecord | null, recoveryCodeHash: string) => Promise<boolean>;
	/** Uses up this person's recovery code and changes nothing else. False when it is not theirs, or already used. */
	spendRecoveryCode: (person: PersonRecord, recoveryCodeHash: string) => Promise<boolean>;
	/**
	 * Runs `body` in one transaction that excludes every other writer of the
	 * tables the operation reads (PostgreSQL: table locks; SQLite: the database
	 * write lock). Its reads and writes cannot be changed in between.
	 * `body` must be safe to run again: on PostgreSQL the whole transaction runs
	 * again, rolled back first, after a deadlock or a lock wait that ran out.
	 * When the locks stay out of reach for the whole retry deadline it throws
	 * `PeopleFenceBusyError` (people-fence-retry.ts).
	 */
	withPeopleWriteFence: <T>(
		lockTables: readonly string[],
		body: (tx: FenceTransaction) => Promise<T>,
	) => Promise<T>;
	/**
	 * SQLite only: the same fence as `withPeopleWriteFence`, for a body that is synchronous, so the process cannot
	 * run anything else between its reads and its writes. It comes from the store, not from the module, so a test
	 * that wraps the store sees the statements a write makes on either backend.
	 */
	withSqliteWriteFence: <T>(body: (tx: SqliteFenceTransaction) => T) => Promise<T>;
	setRecoveryCodeHash: (
		subjectId: string,
		recoveryCodeHash: string,
	) => Promise<void>;
	/** Returns false when another person already uses the name. */
	setSignInName: (subjectId: string, signInName: string) => Promise<boolean>;
	touchSignedIn: (personId: string) => Promise<void>;
}

export function isUniqueViolation(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return (
		code === "23505" ||
		code === "SQLITE_CONSTRAINT_UNIQUE" ||
		/UNIQUE constraint failed/u.test(String(error))
	);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

const INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
/** The days the Remove sentence says (`@pdpp/display/person-removal`) and the seconds the server counts are one number. */
export const PERSON_REMOVAL_RETENTION_SECONDS = PERSON_REMOVAL_RETENTION_DAYS * 24 * 60 * 60;
/** The person can act while neither removal nor pause is set (also see activePersonWhere). */
export function isActivePerson(
	person: Pick<PersonRecord, "removedAt" | "pausedAt">,
): boolean {
	return person.removedAt === null && person.pausedAt === null;
}

/** The SQL form of isActivePerson. `table` names the alias in a join ("p" gives "p.removed_at ..."). */
export function activePersonWhere(table = ""): string {
	const column = table ? `${table}.` : "";
	return `${column}removed_at IS NULL AND ${column}paused_at IS NULL`;
}
/** An admin who can act now (the SQL form of `isLiveAdmin`). */
export function activeAdminWhere(table = ""): string {
	return `${table ? `${table}.` : ""}is_admin = 1 AND ${activePersonWhere(table)}`;
}
const ACTIVE_PERSON = activePersonWhere();
/** The one definition of "an admin who can act now": every write that needs one checks this, in its own transaction. */
export const ACTIVE_ADMIN = activeAdminWhere();
/**
 * A link that still works: not expired, not cancelled and not used. A cancelled or used invitation is closed
 * rather than deleted, so the attempt key it was made with cannot make another while a retry of that attempt
 * can still arrive. Once it would have expired the key is free again (createPeopleInvite), and the next
 * create or cancel deletes it (sweepClosedInvites).
 */
const LIVE_INVITE = "token_hash = ? AND expires_at > ? AND closed_at IS NULL";

async function hasOtherActiveAdmin(tx: FenceTransaction, personId: string): Promise<boolean> {
	const [other] = await tx.query(
		`SELECT 1 FROM people WHERE person_id <> ? AND ${ACTIVE_ADMIN} LIMIT 1`,
		[personId],
	);
	return Boolean(other);
}

/**
 * Remove means removed (R26 item 13): the removed person's identities at the sign-in service are kept, with their name
 * and the date, so the rule for who can join never lets them back in. Bringing them back, "Allow again", or an
 * invitation they accept through the service clears it.
 */
const KEEP_OUT_OF_RULE = `INSERT INTO people_oidc_not_let_back(issuer, oidc_subject, name, removed_at)
	SELECT i.issuer, i.oidc_subject, p.name, ? FROM people_oidc_identities i JOIN people p ON p.person_id = i.person_id
	WHERE i.person_id = ?
	ON CONFLICT(issuer, oidc_subject) DO UPDATE SET name = excluded.name, removed_at = excluded.removed_at`;
const LET_BACK_INTO_RULE = `DELETE FROM people_oidc_not_let_back WHERE EXISTS (
	SELECT 1 FROM people_oidc_identities i WHERE i.person_id = ?
		AND i.issuer = people_oidc_not_let_back.issuer AND i.oidc_subject = people_oidc_not_let_back.oidc_subject)`;

export type PersonAccessAction = "pause" | "remove" | "restore";
type AccessChange =
	| { readonly kind: "changed" | "already"; readonly subjectId: string }
	| { readonly kind: "forbidden" | "not_found" | "last_admin" | "invalid_state" | "no_way_in" };

/**
 * A link to the sign-in service that is on: one made under its client, or one from before links carried a client,
 * which sign-in takes for the active client's (`findOidcLoginSubject`). It is the same link that counts as a way in
 * before the service is turned off or its client changes.
 */
const ACTIVE_SERVICE_LINK = `SELECT 1 FROM people_oidc_identities i JOIN people_oidc_config c
	ON c.slot = 'active' AND c.issuer = i.issuer AND (i.client_id = c.client_id OR i.client_id IS NULL)
	WHERE i.person_id = ? LIMIT 1`;

/**
 * Whether a person put back could sign in. A removed person is not counted when the service is turned off or its
 * client changes, so their link can be gone by now; putting them back with no way in would report a success that
 * leaves them shut out.
 */
export function canSignInWhenRestored(
	person: PersonRecord,
	facts: { readonly peopleCount: number; readonly serviceLinked: boolean; readonly passwordBackedInstallOwner: string | null },
): boolean {
	return person.subjectId === facts.passwordBackedInstallOwner || facts.serviceLinked || canSignInWithPassword(person, facts.peopleCount);
}

/**
 * Whether `action` already holds for this person. When a change committed but its answer was lost, the request
 * got "try again" (outcome unknown) and the route never ran its follow-up (cancelling the person's runs, or
 * resuming their schedules). The repeat finds the change here and answers "already", and the route runs the same
 * follow-up, which is safe to run twice.
 */
function accessAlreadyApplied(person: PersonRecord, action: PersonAccessAction): boolean {
	if (action === "restore") return isActivePerson(person);
	if (action === "pause") return person.removedAt === null && person.pausedAt !== null;
	return person.removedAt !== null;
}

function accessEndOperations(person: PersonRecord, now: number): Array<[string, readonly unknown[]]> {
	const operations: Array<[string, readonly unknown[]]> = [];
	const record = (sql: string, params: readonly unknown[] = []) => { operations.push([sql, params]); };

	const subject = person.subjectId;
	const at = new Date(now * 1000).toISOString();
	record("UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL", [now, subject]);
	// Use the same refresh → token → grant write order as individual grant revocation.
	record("UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = ? WHERE subject_id = ? AND status = 'active'", [at, subject]);
	record("UPDATE tokens SET revoked = TRUE WHERE subject_id = ? AND revoked = FALSE", [subject]);
	record("UPDATE grants SET status = 'revoked' WHERE subject_id = ? AND status = 'active'", [subject]);
	record("UPDATE pdpp_lifecycle_grants SET ended_by = 'server', ended_reason = 'person_access_ended' WHERE subject_id = ? AND ending = 'revoked' AND ended_by IS NULL AND ended_at >= ?", [subject, at]);
	record("UPDATE grant_packages SET status = 'revoked', revoked_at = ? WHERE subject_id = ? AND status = 'active'", [at, subject]);
	record("DELETE FROM owner_device_auth WHERE subject_id = ?", [subject]);
	record("DELETE FROM pending_consents WHERE subject_id = ?", [subject]);
	record("DELETE FROM consent_challenges WHERE owner_subject_id = ?", [subject]);
	// Their open invitations stop working. Closed, not deleted: each keeps its attempt key reserved until it would
	// have expired, so a retry from their browser after access is given back cannot make it again (LIVE_INVITE).
	record("UPDATE people_invites SET closed_at = ? WHERE inviter_id = ? AND closed_at IS NULL", [now, person.personId]);
	// A help link dies with the person's access, and with the access of the admin who made it.
	record(
		`UPDATE people_sign_in_help_links SET ended_at = ?, ended_reason = 'access_ended'
		 WHERE (person_id = ? OR helper_id = ?) AND ${LIVE_HELP_LINK}`,
		[now, person.personId, person.personId, now],
	);

	record("UPDATE device_enrollment_codes SET status = 'revoked', revoked_at = ? WHERE owner_subject_id = ? AND status = 'pending'", [at, subject]);
	// Lock devices before their credentials, as rotation and device revocation do. Sources and checkpoints stay.
	record("UPDATE device_exporters SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE owner_subject_id = ? AND revoked_at IS NULL", [at, at, subject]);
	record(
		`UPDATE device_ingest_credentials SET status = 'revoked', revoked_at = ?
		 WHERE status = 'active' AND device_id IN (SELECT device_id FROM device_exporters WHERE owner_subject_id = ?)`,
		[at, subject],
	);
	record("UPDATE web_push_subscriptions SET revoked_at = ?, updated_at = ? WHERE owner_subject_id = ? AND revoked_at IS NULL", [at, at, subject]);

	record(
		`UPDATE client_event_queue SET status = 'dropped', last_error = 'person_inactive',
		   delivery_claim_id = NULL, delivery_claim_until = NULL
		 WHERE status = 'pending' AND subscription_id IN (SELECT subscription_id FROM client_event_subscriptions WHERE subject_id = ?)`,
		[subject],
	);
	record(
		`UPDATE client_event_subscriptions SET status = 'deleted', updated_at = ?, disabled_at = ?, disabled_reason = 'person_inactive'
		 WHERE subject_id = ? AND status <> 'deleted'`,
		[at, at, subject],
	);

	return operations;
}

async function endPersonAccess(tx: FenceTransaction, person: PersonRecord, now: number): Promise<void> {
	// Every writer of this person's refresh rows and tokens holds the person's key shared (`server/access-keys.ts`), so
	// with it exclusive none runs while the person's access ends, and none can start one that is missed.
	await lockPersonAccessExclusive((sql, params) => tx.query(sql, params), person.subjectId);
	for (const [sql, params] of accessEndOperations(person, now)) await tx.exec(sql, params);
}

export interface SqliteFenceTransaction {
	exec: (sql: string, params?: readonly unknown[]) => number;
	query: <T extends QueryResultRow>(sql: string, params?: readonly unknown[]) => T[];
}

export function withSqlitePeopleFence<T>(body: (tx: SqliteFenceTransaction) => T): Promise<T> {
	const turn = sqliteFenceQueue.then(() => {
	  const database = getDb();
	  return database.transaction(() => body({
	    exec: (sql, params = []) => database.prepare(sql).run(...params).changes,
	    query: <T extends QueryResultRow>(sql: string, params: readonly unknown[] = []) => database.prepare(sql).all<T>(...params),
	  })).immediate();
	});
	sqliteFenceQueue = turn.then(() => undefined, () => undefined);
	return turn;
}

function endPersonAccessSqlite(tx: SqliteFenceTransaction, person: PersonRecord, now: number): void {
	for (const [sql, params] of accessEndOperations(person, now)) tx.exec(sql, params);
}

export async function changePersonAccess(input: {
	readonly action: PersonAccessAction;
	readonly actorSubject: string;
	/** Omitted only from the signed-in person's own delete route. */
	readonly targetPersonId?: string;
	/** The install owner's password lives outside the people table; their subject counts as having one. */
	readonly passwordBackedInstallOwner?: string | null;
	/** Answer whether the change would be made, "changed", or why not, and write nothing. */
	readonly checkOnly?: boolean;
}): Promise<AccessChange> {
	const installOwner = input.passwordBackedInstallOwner ?? null;
	if (!isPostgresStorageBackend()) {
		return await withSqlitePeopleFence((tx): AccessChange => {
			const [actorRow] = tx.query<PersonRow>(
				`SELECT ${PERSON_COLUMNS} FROM people WHERE subject_id = ? AND ${ACTIVE_PERSON}`,
				[input.actorSubject],
			);
			const adminAction = input.targetPersonId !== undefined;
			if (!actorRow || (adminAction && Number(actorRow.is_admin) !== 1)) return { kind: "forbidden" };
			const [targetRow] = adminAction
				? tx.query<PersonRow>(`SELECT ${PERSON_COLUMNS} FROM people WHERE person_id = ?`, [input.targetPersonId])
				: [actorRow];
			if (!targetRow || targetRow.purged_at !== null) return { kind: "not_found" };

			const person = toPerson(targetRow);
			if (accessAlreadyApplied(person, input.action)) return { kind: "already", subjectId: person.subjectId };
			const now = nowSeconds();
			const active = isActivePerson(person);
			if (input.action === "restore") {
				if (active || (person.removedAt !== null && person.removedAt + PERSON_REMOVAL_RETENTION_SECONDS <= now)) {
					return { kind: "invalid_state" };
				}
				const [count] = tx.query<{ n: number }>("SELECT COUNT(*) AS n FROM people", []);
				const serviceLinked = tx.query(ACTIVE_SERVICE_LINK, [person.personId]).length > 0;
				if (!canSignInWhenRestored(person, { peopleCount: Number(count?.n ?? 0), serviceLinked, passwordBackedInstallOwner: installOwner })) {
					return { kind: "no_way_in" };
				}
				endPersonAccessSqlite(tx, person, now);
				tx.exec("UPDATE people SET removed_at = NULL, paused_at = NULL WHERE person_id = ?", [person.personId]);
				tx.exec(LET_BACK_INTO_RULE, [person.personId]);
			} else {
				if (person.removedAt !== null || (input.action === "pause" && !active)) return { kind: "invalid_state" };
				if (active && person.isAdmin && !tx.query(`SELECT 1 FROM people WHERE person_id <> ? AND ${ACTIVE_ADMIN} LIMIT 1`, [person.personId]).length) return { kind: "last_admin" };
				if (input.checkOnly) return { kind: "changed", subjectId: person.subjectId };
				tx.exec(
					"UPDATE people SET removed_at = ?, paused_at = ? WHERE person_id = ?",
					[input.action === "remove" ? now : null, input.action === "pause" ? now : null, person.personId],
				);
				if (input.action === "remove") tx.exec(KEEP_OUT_OF_RULE, [isoNow(), person.personId]);
				endPersonAccessSqlite(tx, person, now);
			}
			return { kind: "changed", subjectId: person.subjectId };
	});
	}
	return await createPeopleStore().withPeopleWriteFence(["people"], async (tx) => {
		const [actorRow] = await tx.query<PersonRow>(
			`SELECT ${PERSON_COLUMNS} FROM people WHERE subject_id = ? AND ${ACTIVE_PERSON}`,
			[input.actorSubject],
		);
		const adminAction = input.targetPersonId !== undefined;
		if (!actorRow || (adminAction && Number(actorRow.is_admin) !== 1)) return { kind: "forbidden" };
		const [targetRow] = adminAction
			? await tx.query<PersonRow>(`SELECT ${PERSON_COLUMNS} FROM people WHERE person_id = ?`, [input.targetPersonId])
			: [actorRow];
		if (!targetRow || targetRow.purged_at !== null) return { kind: "not_found" };

		const person = toPerson(targetRow);
		if (accessAlreadyApplied(person, input.action)) return { kind: "already", subjectId: person.subjectId };
		const now = nowSeconds();
		const active = isActivePerson(person);
		if (input.action === "restore") {
			if (active || (person.removedAt !== null && person.removedAt + PERSON_REMOVAL_RETENTION_SECONDS <= now)) {
				return { kind: "invalid_state" };
			}
			const [count] = await tx.query<{ n: number | string }>("SELECT COUNT(*) AS n FROM people", []);
			const serviceLinked = (await tx.query(ACTIVE_SERVICE_LINK, [person.personId])).length > 0;
			if (!canSignInWhenRestored(person, { peopleCount: Number(count?.n ?? 0), serviceLinked, passwordBackedInstallOwner: installOwner })) {
				return { kind: "no_way_in" };
			}
			await endPersonAccess(tx, person, now);
			await tx.exec("UPDATE people SET removed_at = NULL, paused_at = NULL WHERE person_id = ?", [person.personId]);
			await tx.exec(LET_BACK_INTO_RULE, [person.personId]);
		} else {
			if (person.removedAt !== null || (input.action === "pause" && !active)) return { kind: "invalid_state" };
			if (active && person.isAdmin && !(await hasOtherActiveAdmin(tx, person.personId))) return { kind: "last_admin" };
			if (input.checkOnly) return { kind: "changed", subjectId: person.subjectId };
			await tx.exec(
				"UPDATE people SET removed_at = ?, paused_at = ? WHERE person_id = ?",
				[input.action === "remove" ? now : null, input.action === "pause" ? now : null, person.personId],
			);
			if (input.action === "remove") await tx.exec(KEEP_OUT_OF_RULE, [isoNow(), person.personId]);
			await endPersonAccess(tx, person, now);
		}
		return { kind: "changed", subjectId: person.subjectId };
	});
}

/** An admin who is no longer one cannot have made a link that still works. Takes [now, the person, now]. */
const END_LINKS_OF_DEMOTED_ADMIN = `UPDATE people_sign_in_help_links SET ended_at = ?, ended_reason = 'admin_role_removed' WHERE helper_id = ? AND ${LIVE_HELP_LINK}`;

type RoleChangeResult =
	| { kind: "changed"; subjectId: string }
	| { kind: "forbidden" | "last_admin" | "not_found" };

export async function setPersonAdmin(
	adminSubject: string,
	personId: string,
	isAdmin: boolean,
): Promise<RoleChangeResult> {
	// Serialize every write that can reduce the number of active admins. A
	// conditional UPDATE alone on PostgreSQL can see a different admin's
	// uncommitted demotion and allow both demotions to succeed.
	if (!isPostgresStorageBackend()) {
		return await withSqlitePeopleFence((tx): RoleChangeResult => {
			const [actor] = tx.query(
				`SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN}`,
				[adminSubject],
			);
			if (!actor) return { kind: "forbidden" };
			const [target] = tx.query<{ is_admin: number; subject_id: string }>(
				`SELECT is_admin, subject_id FROM people WHERE person_id = ? AND ${ACTIVE_PERSON}`,
				[personId],
			);
			if (!target) return { kind: "not_found" };
			if (!isAdmin && Number(target.is_admin) === 1 && !tx.query(`SELECT 1 FROM people WHERE person_id <> ? AND ${ACTIVE_ADMIN} LIMIT 1`, [personId]).length) {
				return { kind: "last_admin" };
			}
			tx.exec("UPDATE people SET is_admin = ? WHERE person_id = ?", [
				isAdmin ? 1 : 0,
				personId,
			]);
			if (!isAdmin) { const now = nowSeconds(); tx.exec(END_LINKS_OF_DEMOTED_ADMIN, [now, personId, now]); }
			return { kind: "changed", subjectId: target.subject_id };
	});
	}
	return await createPeopleStore().withPeopleWriteFence(["people"], async (tx) => {
		const [actor] = await tx.query(
			`SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN}`,
			[adminSubject],
		);
		if (!actor) return { kind: "forbidden" };
		const [target] = await tx.query<{ is_admin: number; subject_id: string }>(
			`SELECT is_admin, subject_id FROM people WHERE person_id = ? AND ${ACTIVE_PERSON}`,
			[personId],
		);
		if (!target) return { kind: "not_found" };
		if (!isAdmin && Number(target.is_admin) === 1 && !(await hasOtherActiveAdmin(tx, personId))) {
			return { kind: "last_admin" };
		}
		await tx.exec("UPDATE people SET is_admin = ? WHERE person_id = ?", [
			isAdmin ? 1 : 0,
			personId,
		]);
		if (!isAdmin) { const now = nowSeconds(); await tx.exec(END_LINKS_OF_DEMOTED_ADMIN, [now, personId, now]); }
		return { kind: "changed", subjectId: target.subject_id };
	});
}

interface InviteRow {
	invite_id: string;
	name: string;
	expires_at: number | string;
}

function inviteDetails(row: InviteRow) {
	return { id: row.invite_id, name: row.name, expiresAt: Number(row.expires_at) };
}

function hashInviteToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** What an admin's client sends to make "try again" safe: a random key per attempt, kept by the client. */
export const INVITE_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{32,64}$/u;

export interface CreatedInvite {
	readonly id: string;
	readonly name: string;
	readonly expiresAt: number;
	readonly token: string;
}

/** One attempt at making an invitation: the client's key, and the server-only key it is bound to. */
export interface InviteAttempt {
	readonly key: string;
	readonly linkKey: Buffer;
}

/** Stored in place of the key. Without the server's link key a guessed key cannot be checked against it. */
function attemptKeyHash(attempt: InviteAttempt): string {
	return createHmac("sha256", attempt.linkKey).update(`people-invite-key-v1\0${attempt.key}`).digest("hex");
}

/**
 * The link's token for an attempt: HMAC-SHA256 under the server-only link key of the invitation id
 * and the attempt's key. A replay recomputes the same token, so the server keeps no copy of it. The
 * strength is the server's (a 256-bit key the client never sees); the client's key only makes the
 * token specific to the attempt, so a weak client key cannot weaken the link, and the id, which a
 * roster reader can see, adds nothing an attacker can use.
 */
function attemptToken(attempt: InviteAttempt, inviteId: string): string {
	return createHmac("sha256", attempt.linkKey).update(`people-invite-v1\0${inviteId}\0${attempt.key}`).digest("base64url");
}

/**
 * Make an invitation. With an `attempt`, a second request from the same admin with the same key and
 * name returns the same invitation: same id, expiry and link, as the first answer would have (a
 * replay returns the original result). A link that already reached the admin keeps working. The
 * unique index on (inviter, key hash) makes racing requests agree on one row. The same key with
 * another name is refused. Returns null when inviting is off or the caller is not an active admin.
 */
export async function createPeopleInvite(adminSubject: string, name: string): Promise<CreatedInvite | null>;
export async function createPeopleInvite(
	adminSubject: string,
	name: string,
	attempt: InviteAttempt | undefined,
): Promise<CreatedInvite | { readonly reused: true } | { readonly closed: true } | null>;
export async function createPeopleInvite(
	adminSubject: string,
	name: string,
	attempt?: InviteAttempt,
): Promise<CreatedInvite | { readonly reused: true } | { readonly closed: true } | null> {
	const inviteId = `inv_${randomBytes(16).toString("base64url")}`;
	const token = attempt ? attemptToken(attempt, inviteId) : randomBytes(32).toString("base64url");
	const keyHash = attempt ? attemptKeyHash(attempt) : null;
	const expiresAt = nowSeconds() + INVITE_TTL_SECONDS;
	const INVITER = `(SELECT person_id FROM people WHERE subject_id = ?)`;
	await sweepClosedInvites();
	if (keyHash) {
		// A lapsed invitation from this admin's own earlier attempt would otherwise hold the key forever.
		await run(
			`DELETE FROM people_invites WHERE idempotency_key_hash = ? AND expires_at <= ? AND inviter_id = ${INVITER}`,
			[keyHash, nowSeconds(), adminSubject],
		);
	}
	// Check the ownership mark and the actor's role in the write itself.
	const changed = await run(
		`INSERT INTO people_invites(invite_id, token_hash, inviter_id, name, expires_at, idempotency_key_hash)
		 SELECT ?, ?, person_id, ?, ?, ? FROM people
		 WHERE subject_id = ? AND ${ACTIVE_ADMIN}
		 AND EXISTS (SELECT 1 FROM people_install_state WHERE inviting_allowed_at IS NOT NULL)
		 ON CONFLICT (inviter_id, idempotency_key_hash) WHERE idempotency_key_hash IS NOT NULL DO NOTHING`,
		[inviteId, hashInviteToken(token), name, expiresAt, keyHash, adminSubject],
	);
	if (changed === 1) return { id: inviteId, name, expiresAt, token };
	if (!(attempt && keyHash)) return null;
	const existing = await first<{ invite_id: string; name: string; expires_at: number | string; token_hash: string; closed_at: number | string | null }>(
		`SELECT invite_id, name, expires_at, token_hash, closed_at FROM people_invites
		 WHERE idempotency_key_hash = ? AND expires_at > ?
		 AND inviter_id = (SELECT person_id FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN})`,
		[keyHash, nowSeconds(), adminSubject],
	);
	if (!existing) return null;
	if (existing.name !== name) return { reused: true };
	// The invitation this attempt made was cancelled or used since: the same press must not make a new one.
	if (existing.closed_at !== null) return { closed: true };
	// The replay recomputes the link rather than reading it, so it must be the link this invitation was made
	// with. If the stored hash is for another token (made under another key, or changed), answering with the
	// recomputed link would hand out a link that does not work and call it the original: refuse instead.
	const replayToken = attemptToken(attempt, existing.invite_id);
	if (hashInviteToken(replayToken) !== existing.token_hash) return { reused: true };
	return { id: existing.invite_id, name, expiresAt: Number(existing.expires_at), token: replayToken };
}

export async function listPeopleInvites() {
	const rows = await sqlAll<InviteRow>(
		"SELECT invite_id, name, expires_at FROM people_invites WHERE expires_at > ? AND closed_at IS NULL ORDER BY expires_at, invite_id",
		[nowSeconds()],
	);
	return rows.map(inviteDetails);
}

/** Delete cancelled or used invitations past their expiry: nothing reads them, and their key is free again. */
async function sweepClosedInvites() {
	await run("DELETE FROM people_invites WHERE closed_at IS NOT NULL AND expires_at <= ?", [nowSeconds()]);
}

export async function cancelPeopleInvite(adminSubject: string, inviteId: string): Promise<boolean> {
	await sweepClosedInvites();
	return (await run(
		`UPDATE people_invites SET closed_at = ? WHERE invite_id = ? AND expires_at > ? AND closed_at IS NULL
		 AND EXISTS (SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN})`,
		[nowSeconds(), inviteId, nowSeconds(), adminSubject],
	)) === 1;
}

export async function previewPeopleInvite(token: string) {
	if (!INVITE_TOKEN_PATTERN.test(token)) return null;
	const row = await first<{ expires_at: number | string; invited_by: string; inviter_name_source: NameSource; name: string }>(
		`SELECT i.name, i.expires_at, p.name AS invited_by, p.name_source AS inviter_name_source FROM people_invites i
		 JOIN people p ON p.person_id = i.inviter_id WHERE ${LIVE_INVITE}`,
		[hashInviteToken(token), nowSeconds()],
	);
	if (!row) return null;
	// An admin who has not chosen a name still carries the placeholder; the invited person is not shown it.
	const invitedBy = personDisplayName({ name: row.invited_by, nameSource: row.inviter_name_source });
	return { name: row.name, expiresAt: Number(row.expires_at), invitedBy };
}

type RedeemInviteResult =
	| { readonly kind: "invalid" | "name_taken" | "identity_taken" | "stale_provider" | "not_admitted" }
	| { readonly kind: "joined"; readonly person: PersonRecord };

interface ProviderInviteIdentity {
	issuer: string;
	subject: string;
	revision: string;
	/** The service's email for the person, else its username. */
	contact?: string | null;
	/** The name the service gave (see `profileFromClaims`). It replaces the invitation's name; with none, the invitation's stays. */
	name?: string | null;
	/** The groups the service sent at this sign-in, with their claim; stored with the link, and checked against the rule. */
	groups?: GroupsEvidence;
}

/**
 * What lets a person with no DataConnect here join through the service: an invitation an admin made for them, or the
 * rule the admin wrote for many people ("Who can join", R26). Everything after the proof is the same path.
 */
export type ServiceJoinProof = { readonly kind: "invite"; readonly token: string } | { readonly kind: "rule" };

/** The name a person who joins by the rule starts with when the service gave none. It is replaced at their next sign-in. */
const RULE_JOIN_PLACEHOLDER_NAME = "New person";

// Throw inside the transaction so a conflict never spends the invitation.
class InviteProviderConflict extends Error {
	readonly kind: "identity_taken" | "stale_provider" | "not_admitted";
	constructor(kind: "identity_taken" | "stale_provider" | "not_admitted") {
		super(kind);
		this.kind = kind;
	}
}

export async function redeemPeopleInvite(input: { readonly token: string } & (
	| {
		readonly name: string;
		readonly signInName: string;
		readonly verifier: OwnerPasswordVerifier;
		readonly recoveryCodeHash: string;
	}
	| { readonly provider: ProviderInviteIdentity }
)): Promise<RedeemInviteResult> {
	if (!INVITE_TOKEN_PATTERN.test(input.token)) return { kind: "invalid" };
	const proof: ServiceJoinProof = { kind: "invite", token: input.token };
	if ("provider" in input) return joinThroughService({ proof, provider: input.provider });
	await settleBeforeFirstMemberOf(proof);
	return joinPerson({ ...input, proof, provider: null });
}

/**
 * Before a second person can exist, the one person gets what is provably theirs (server/people-upgrade.ts). Every way
 * to join runs this first: the password invitation (redeemPeopleInvite) and both service joins (joinThroughService).
 * An invitation proof counts only while the invitation is live, as it did before the service joins existed; a rule
 * join has no invitation to check. Loaded here, not at the top: people-upgrade.ts reads this module.
 */
async function settleBeforeFirstMemberOf(proof: ServiceJoinProof): Promise<void> {
	if (await installHasSeveralPeople()) return;
	if (proof.kind === "invite" && !(await previewPeopleInvite(proof.token))) return;
	const { settleBeforeFirstMember } = await import("../people-upgrade.ts");
	await settleBeforeFirstMember(createPeopleStore());
}

/**
 * THE join through the sign-in service, for both proofs. The proof is checked and spent, the person made and the
 * service identity linked in one transaction; an invitation is never spent by a join that fails. The first person's
 * records are settled before it, as for a password invitation.
 */
export async function joinThroughService(input: {
	readonly proof: ServiceJoinProof;
	readonly provider: ProviderInviteIdentity;
}): Promise<RedeemInviteResult> {
	await settleBeforeFirstMemberOf(input.proof);
	return joinPerson({ proof: input.proof, provider: input.provider });
}

async function joinPerson(input: { readonly proof: ServiceJoinProof; readonly provider: ProviderInviteIdentity | null } & (
	| {
		readonly name: string;
		readonly signInName: string;
		readonly verifier: OwnerPasswordVerifier;
		readonly recoveryCodeHash: string;
	}
	| Record<never, never>
)): Promise<RedeemInviteResult> {
	const { proof, provider } = input;
	if (proof.kind === "invite" && !INVITE_TOKEN_PATTERN.test(proof.token)) return { kind: "invalid" };
	if (proof.kind === "rule" && !provider) return { kind: "invalid" };
	const personId = newPersonId();
	const subjectId = `person_${randomBytes(16).toString("base64url")}`;
	const tokenHash = proof.kind === "invite" ? hashInviteToken(proof.token) : "";
	const insert = `${INSERT_PERSON} RETURNING ${PERSON_COLUMNS}`;
	// Where a new person's name comes from. The service's verified name replaces the admin's invitation name.
	// A name typed on the join form is the person's own only when it differs from the invitation's: the form
	// arrives filled with the invitation's name, and sending it back untouched is not a choice. Someone who joins
	// by the rule has no invitation name; with none from the service they start on a placeholder the service replaces.
	const nameFor = (invitedName: string | null): { name: string; nameSource: NameSource } => {
		if (provider?.name) return { name: provider.name, nameSource: "provider" };
		if (invitedName === null) return { name: RULE_JOIN_PLACEHOLDER_NAME, nameSource: "default" };
		if ("name" in input && input.name && input.name !== invitedName) return { name: input.name, nameSource: "typed" };
		return { name: invitedName, nameSource: "invite" };
	};
	const values = (invitedName: string | null) =>
		personValues(personId, {
			isAdmin: false,
			...nameFor(invitedName),
			signInName: "signInName" in input ? input.signInName : null,
			subjectId,
			verifier: "verifier" in input ? input.verifier : null,
		}, nowSeconds(), "recoveryCodeHash" in input ? input.recoveryCodeHash : null);
	const providerCurrent = `SELECT 1 FROM people_oidc_config
		WHERE slot = 'active' AND revision = ? AND issuer = ?
		AND EXISTS (SELECT 1 FROM people_install_state WHERE inviting_allowed_at IS NOT NULL)`;
	// A link made under another client names no one under the active one, so it does not hold the subject. A link with
	// no client does: sign-in takes it for the active client's (`findOidcLoginSubject`), and it may be its person's only
	// way in, so it stays and the join is refused.
	const dropStaleLink = `DELETE FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?
		AND client_id <> (SELECT client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ?)`;
	const linkIdentity = `INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, contact, client_id)
		SELECT ?, ?, ?, ?, client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ? AND issuer = ?
		ON CONFLICT(issuer, oidc_subject) DO NOTHING`;
	// After the link: what the service sent is kept with it; a rule join is recorded as one; an invitation the
	// person accepted through the service clears any "not let back in" mark on them.
	const afterLink = (): Array<[string, unknown[]]> => {
		if (!provider) return [];
		const now = isoNow();
		const steps: Array<[string, unknown[]]> = [];
		const groups = provider.groups ? storedGroups(provider.groups) : null;
		if (groups !== null) steps.push([UPSERT_LAST_GROUPS_SQL, [personId, provider.subject, groups, now, provider.revision, provider.issuer]]);
		// A rule join keeps the groups it was made in, with the account and configuration they came from ("No longer
		// in" means having been in them first, as that same account), and the name of the service it was made through.
		if (proof.kind === "rule") {
			steps.push([
				`INSERT INTO people_oidc_rule_joins(person_id, joined_at, groups_json, oidc_subject, revision, service)
				SELECT ?, ?, ?, ?, revision, label FROM people_oidc_config WHERE slot = 'active' AND revision = ? AND issuer = ?`,
				[personId, now, groups, provider.subject, provider.revision, provider.issuer],
			]);
		}
		else steps.push(["DELETE FROM people_oidc_not_let_back WHERE issuer = ? AND oidc_subject = ?", [provider.issuer, provider.subject]]);
		return steps;
	};
	// The rule is checked again here, on what the transaction reads: a rule changed, a removal or a link made since
	// the sign-in decided wins over that decision. The groups count only if read under the claim saved now; read under
	// another, they are not known, and a group rule refuses. (`providerCurrent` has already required the owner's check
	// under People, so the saved rule is the rule in force.)
	const admitted = (row: AdmissionRow | undefined, links: ArrivalLinkRow[], notLetBack: unknown[]) => {
		const { rule, groupsClaim } = admissionFromRow(row);
		return decideArrival(rule, arrivalFromRows(links, notLetBack, groupsUnder(groupsClaim, provider?.groups))).kind === "join";
	};

	try {
		// Claim, insert and (for provider sign-in) link commit together.
		const row = isPostgresStorageBackend()
			? await withPostgresTransaction(async (client) => {
				if (provider) {
					// Exclude activation before taking any invite or People locks.
					await client.query("LOCK TABLE people_oidc_config IN ROW EXCLUSIVE MODE");
					const config = await client.query(forPostgres(`${providerCurrent} FOR SHARE`), [provider.revision, provider.issuer]);
					if (!config.rowCount) throw new InviteProviderConflict("stale_provider");
				}
				let invitedName: string | null = null;
				if (proof.kind === "invite") {
					// Evaluate the clock on the locked row. A DELETE predicate on
					// the target row can run before a wait for its row lock.
					const claimed = (await client.query<{ name: string }>(
						`WITH locked AS MATERIALIZED (
							SELECT invite_id, expires_at, closed_at FROM people_invites WHERE token_hash = $1 FOR UPDATE
						)
						UPDATE people_invites AS invite SET closed_at = FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::bigint
						FROM locked
						WHERE invite.invite_id = locked.invite_id
							AND locked.expires_at > EXTRACT(EPOCH FROM clock_timestamp())
							AND locked.closed_at IS NULL
						RETURNING invite.name`,
						[tokenHash],
					)).rows[0];
					if (!claimed) return undefined;
					invitedName = claimed.name;
				} else if (provider) {
					const rule = (await client.query<AdmissionRow>(forPostgres(`${ADMISSION_SQL} FOR SHARE`), [provider.issuer])).rows[0];
					const links = (await client.query<ArrivalLinkRow>(forPostgres(ARRIVAL_LINK_SQL), [provider.revision, provider.issuer, provider.subject])).rows;
					const notLetBack = (await client.query(forPostgres(NOT_LET_BACK_SQL), [provider.issuer, provider.subject])).rows;
					if (!admitted(rule, links, notLetBack)) throw new InviteProviderConflict("not_admitted");
				}
				const person = (await client.query<PersonRow>(forPostgres(insert), values(invitedName))).rows[0];
				if (provider) await client.query(forPostgres(dropStaleLink), [provider.issuer, provider.subject, provider.revision]);
				if (provider && !(await client.query(forPostgres(linkIdentity),
					[provider.issuer, provider.subject, personId, provider.contact ?? null, provider.revision, provider.issuer])).rowCount) throw new InviteProviderConflict("identity_taken");
				for (const [sql, params] of afterLink()) await client.query(forPostgres(sql), params);
				return person;
			})
			: getDb().transaction(() => {
				const db = getDb();
				if (provider && !db.prepare(providerCurrent).get(provider.revision, provider.issuer)) {
					throw new InviteProviderConflict("stale_provider");
				}
				let invitedName: string | null = null;
				if (proof.kind === "invite") {
					// BEGIN IMMEDIATE has acquired the writer lock before SQLite reads its clock.
					const claimed = db.prepare(
						"UPDATE people_invites SET closed_at = unixepoch() WHERE token_hash = ? AND expires_at > unixepoch() AND closed_at IS NULL RETURNING name",
					).get<{ name: string }>(tokenHash);
					if (!claimed) return undefined;
					invitedName = claimed.name;
				} else if (provider) {
					const rule = db.prepare(ADMISSION_SQL).get<AdmissionRow>(provider.issuer);
					const links = db.prepare(ARRIVAL_LINK_SQL).all<ArrivalLinkRow>(provider.revision, provider.issuer, provider.subject);
					const notLetBack = db.prepare(NOT_LET_BACK_SQL).all(provider.issuer, provider.subject);
					if (!admitted(rule, links, notLetBack)) throw new InviteProviderConflict("not_admitted");
				}
				const person = db.prepare(insert).get<PersonRow>(...values(invitedName));
				if (provider) db.prepare(dropStaleLink).run(provider.issuer, provider.subject, provider.revision);
				if (provider && !db.prepare(linkIdentity).run(provider.issuer, provider.subject, personId, provider.contact ?? null, provider.revision, provider.issuer).changes) {
					throw new InviteProviderConflict("identity_taken");
				}
				for (const [sql, params] of afterLink()) db.prepare(sql).run(...params);
				return person;
			}).immediate();
		return row ? { kind: "joined", person: toPerson(row) } : { kind: "invalid" };
	} catch (error) {
		if (error instanceof InviteProviderConflict) return { kind: error.kind };
		if (isUniqueViolation(error)) return { kind: "name_taken" };
		throw error;
	}
}

/** Fences on SQLite run one at a time in this process. */
let sqliteFenceQueue: Promise<void> = Promise.resolve();

/** One fence attempt on PostgreSQL, inside the budget it is given (people-fence-transaction.ts). */
async function runFenceTransaction<T>(
	budget: FenceBudget,
	lockTables: readonly string[],
	body: (tx: FenceTransaction) => Promise<T>,
): Promise<T> {
	// The connection comes from the pool within the time left; nothing has been written yet,
	// and a connection that arrives late goes straight back.
	const client = await connectWithin(getPostgresPool(), budget.remainingMs());
	return runFenceOnClient(client, budget, lockTables, body, forPostgres);
}

/** A pooled connection, or `PeopleFenceBusyError`'s cause when none arrives in time. A late connection goes back unused. */
async function connectWithin(
	pool: ReturnType<typeof getPostgresPool>,
	ms: number,
): Promise<PoolClient> {
	const connecting = pool.connect();
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			connecting,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new FenceDeadlineReached()), Math.max(1, ms));
			}),
		]);
	} catch (error) {
		connecting.then(
			(late) => late.release(),
			() => undefined,
		);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

export function createPeopleStore(): PeopleStore {
	async function findOne(
		where: string,
		value: string,
	): Promise<PersonRecord | null> {
		const row = await first<PersonRow>(
			`SELECT ${PERSON_COLUMNS} FROM people WHERE ${where} = ?`,
			[value],
		);
		return row ? toPerson(row) : null;
	}

	return {
		async adoptInstallOwner(subjectId, options = {}) {
			const checkpoint = options.checkpoint ?? (() => undefined);
			const now = nowSeconds();
			const personId = newPersonId();
			// One transaction. The install's owner is decided once: the first run
			// records it. A later run under a different subject is refused.
			// A removed original owner keeps an inactive identity so adoption
			// itself cannot recreate their access.
			if (isPostgresStorageBackend()) {
				await withPostgresTransaction(async (client) => {
					await client.query(
						"INSERT INTO people_install_state(singleton) VALUES(1) ON CONFLICT(singleton) DO NOTHING",
					);
					const state = (
						await client.query<{ adopted_subject_id: string | null }>(
							"SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1 FOR UPDATE",
						)
					).rows[0];
					const adopted = state?.adopted_subject_id ?? null;
					const present = (
						await client.query<{ n: number | string }>(
							"SELECT COUNT(*) AS n FROM people WHERE subject_id = $1",
							[adopted ?? subjectId],
						)
					).rows[0];
					const everyone = (
						await client.query<{ n: number | string }>(
							"SELECT COUNT(*) AS n FROM people",
						)
					).rows[0];
					const decision = decideAdoption({
						adopted,
						configured: subjectId,
						ownerPresent: Number(present?.n ?? 0) > 0,
						peopleCount: Number(everyone?.n ?? 0),
					});
					if (decision === "ready") return;
					if (decision === "record") {
						await client.query(
							"UPDATE people_install_state SET adopted_subject_id = $1 WHERE singleton = 1",
							[subjectId],
						);
						return;
					}
					const dataSubjects = new Set<string>();
					for (const table of INSTALL_DATA_TABLES) {
						const column = BY_OWNER_COLUMN[table];
						const exists = (
							await client.query<{ found: string | null }>("SELECT to_regclass($1) AS found", [table])
						).rows[0]?.found;
						if (!exists) continue;
						const found = await client.query<{ subject: string }>(
							`SELECT DISTINCT ${column} AS subject FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> ''`,
						);
						for (const row of found.rows) dataSubjects.add(row.subject);
					}
					refuseInstallDataOfAnotherSubject(subjectId, dataSubjects);
					const legacy = (
						await client.query<{ verifier_json: string }>(
							"SELECT verifier_json FROM owner_password_verifier WHERE singleton = 1 FOR UPDATE",
						)
					).rows[0];
					await client.query(
						`INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
             VALUES($1, $2, $3, $4, 1, $5)`,
						[personId, subjectId, PLACEHOLDER_ADMIN_NAME, legacy?.verifier_json ?? null, now],
					);
					checkpoint("person_inserted");
					await client.query(
						"DELETE FROM owner_password_verifier WHERE singleton = 1",
					);
					await client.query(
						"UPDATE people_install_state SET adopted_subject_id = $1 WHERE singleton = 1",
						[subjectId],
					);
					checkpoint("legacy_verifier_removed");
				});
			} else {
				const database = getDb();
				database
					.transaction(() => {
						database
							.prepare(
								"INSERT OR IGNORE INTO people_install_state(singleton) VALUES(1)",
							)
							.run();
						const adopted =
							database
								.prepare(
									"SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1",
								)
								.get<{ adopted_subject_id: string | null }>()
								?.adopted_subject_id ?? null;
						const present = database
							.prepare(
								"SELECT COUNT(*) AS n FROM people WHERE subject_id = ?",
							)
							.get<{ n: number }>(adopted ?? subjectId);
						const everyone = database
							.prepare("SELECT COUNT(*) AS n FROM people")
							.get<{ n: number }>();
						const decision = decideAdoption({
							adopted,
							configured: subjectId,
							ownerPresent: Number(present?.n ?? 0) > 0,
							peopleCount: Number(everyone?.n ?? 0),
						});
						if (decision === "ready") return;
						if (decision === "record") {
							database
								.prepare(
									"UPDATE people_install_state SET adopted_subject_id = ? WHERE singleton = 1",
								)
								.run(subjectId);
							return;
						}
						const dataSubjects = new Set<string>();
						for (const table of INSTALL_DATA_TABLES) {
							const column = BY_OWNER_COLUMN[table];
							const exists = database
								.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
								.get<{ found: number }>(table);
							if (!exists) continue;
							const found = database
								.prepare(
									`SELECT DISTINCT ${column} AS subject FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> ''`,
								)
								.all<{ subject: string }>();
							for (const row of found) dataSubjects.add(row.subject);
						}
						refuseInstallDataOfAnotherSubject(subjectId, dataSubjects);
						const legacy = database
							.prepare(
								"SELECT verifier_json FROM owner_password_verifier WHERE singleton = 1",
							)
							.get<{ verifier_json: string }>();
						database
							.prepare(
								`INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
                 VALUES(?, ?, ?, ?, 1, ?)`,
							)
							.run(personId, subjectId, PLACEHOLDER_ADMIN_NAME, legacy?.verifier_json ?? null, now);
						checkpoint("person_inserted");
						database
							.prepare("DELETE FROM owner_password_verifier WHERE singleton = 1")
							.run();
						database
							.prepare(
								"UPDATE people_install_state SET adopted_subject_id = ? WHERE singleton = 1",
							)
							.run(subjectId);
						checkpoint("legacy_verifier_removed");
					})
					.immediate();
			}
			const adopted = await findOne("subject_id", subjectId);
			if (!adopted)
				throw new Error("The install owner could not be adopted as a person.");
			return adopted;
		},
		async readAdoptedSubject() {
			const row = await first<{ adopted_subject_id: string | null }>(
				"SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1",
			);
			return row?.adopted_subject_id ?? null;
		},
		async count() {
			const row = await first<{ n: number | string }>(
				"SELECT COUNT(*) AS n FROM people",
			);
			return Number(row?.n ?? 0);
		},
		async createPerson(input) {
			const personId = newPersonId();
			await run(INSERT_PERSON, personValues(personId, input, nowSeconds()));
			const created = await findOne("person_id", personId);
			if (!created) throw new Error("The person was not saved.");
			return created;
		},
		findBySignInName: (signInName) =>
			findOne("sign_in_name", signInName.toLowerCase()),
		findBySubject: (subjectId) => findOne("subject_id", subjectId),
		async list() {
			return (
				await sqlAll<PersonRow>(
					`SELECT ${PERSON_COLUMNS} FROM people ORDER BY created_at, person_id`,
				)
			).map(toPerson);
		},
		async readInvitingAllowedAt() {
			const row = await first<{ inviting_allowed_at: number | string | null }>(
				"SELECT inviting_allowed_at FROM people_install_state WHERE singleton = 1",
			);
			return row?.inviting_allowed_at == null
				? null
				: Number(row.inviting_allowed_at);
		},
		async recoverPassword(input) {
			const verifierJson = JSON.stringify(
				parseOwnerPasswordVerifier(input.newVerifier),
			);
			const now = nowSeconds();
			if (isPostgresStorageBackend()) {
				return await withPostgresTransaction(async (client) => {
					const claimed = await client.query<{ subject_id: string }>(
						`UPDATE people SET verifier_json = $1, recovery_code_hash = $2
              WHERE person_id = $3 AND recovery_code_hash = $4 AND ${ACTIVE_PERSON} RETURNING subject_id`,
						[
							verifierJson,
							input.newRecoveryCodeHash,
							input.personId,
							input.recoveryCodeHash,
						],
					);
					const subject = claimed.rows[0]?.subject_id;
					if (!subject) return false;
					for (const [sql, params] of passwordResetEndStatements({ now, subjectId: subject })) {
						await client.query(forPostgres(sql), [...params]);
					}
					return true;
				});
			}
			const database = getDb();
			return database
				.transaction(() => {
					const claimed = database
						.prepare(
							`UPDATE people SET verifier_json = ?, recovery_code_hash = ?
                WHERE person_id = ? AND recovery_code_hash = ? AND ${ACTIVE_PERSON}`,
						)
						.run(
							verifierJson,
							input.newRecoveryCodeHash,
							input.personId,
							input.recoveryCodeHash,
						);
					if (claimed.changes !== 1) return false;
					const subject = database
						.prepare("SELECT subject_id FROM people WHERE person_id = ?")
						.get<{ subject_id: string }>(input.personId)?.subject_id;
					if (!subject) return false;
					for (const [sql, params] of passwordResetEndStatements({ now, subjectId: subject })) {
						database.prepare(sql).run(...params);
					}
					return true;
				})
				.immediate();
		},
		async holdsRecoveryCode(person, recoveryCodeHash) {
			const row = await first(
				`SELECT 1 AS found FROM people WHERE person_id = ? AND recovery_code_hash = ? AND ${ACTIVE_PERSON}`,
				[person?.personId ?? "", recoveryCodeHash],
			);
			return row !== undefined;
		},
		async spendRecoveryCode(person, recoveryCodeHash) {
			const spent = await run(
				`UPDATE people SET recovery_code_hash = NULL WHERE person_id = ? AND recovery_code_hash = ? AND ${ACTIVE_PERSON}`,
				[person.personId, recoveryCodeHash],
			);
			return spent === 1;
		},
		async withPeopleWriteFence(lockTables, body) {
			if (isPostgresStorageBackend()) {
				return await runFenceAttempts((budget) =>
					runFenceTransaction(budget, lockTables, body),
				);
			}
			// SQLite: one connection, so BEGIN IMMEDIATE holds the write lock and
			// nothing else runs on it until COMMIT or ROLLBACK. Two fences in this
			// process queue up behind each other instead of nesting.
			const turn = sqliteFenceQueue.then(async () => {
				const database = getDb();
				database.exec("BEGIN IMMEDIATE");
				try {
					const result = await body({
						exec: async (sql, params = []) =>
							database.prepare(sql).run(...params).changes,
						query: async <T extends QueryResultRow>(
							sql: string,
							params: readonly unknown[] = [],
						) => database.prepare(sql).all<T>(...params),
					});
					database.exec("COMMIT");
					return result;
				} catch (error) {
					database.exec("ROLLBACK");
					throw error;
				}
			});
			sqliteFenceQueue = turn.then(
				() => undefined,
				() => undefined,
			);
			return await turn;
		},
		withSqliteWriteFence: withSqlitePeopleFence,
		async setRecoveryCodeHash(subjectId, recoveryCodeHash) {
			const changed = await run(
				"UPDATE people SET recovery_code_hash = ? WHERE subject_id = ?",
				[recoveryCodeHash, subjectId],
			);
			if (changed !== 1) throw new Error("No person has that subject.");
		},
		async setOwnName(scope, name, options = {}) {
			const { personId: subjectId } = requirePersonScope(scope);
			if (personNameFromInput(name) !== name) throw new Error("A name must pass the name rule before it is stored.");
			// The open-install rule (read-authority.ts openInstancePerson): active means neither removed nor paused.
			const soleActive = options.onlyWhileSoleActivePerson
				? " AND (SELECT COUNT(*) FROM people WHERE removed_at IS NULL AND paused_at IS NULL) = 1"
				: "";
			return (
				(await run(
					`UPDATE people SET name = ?, name_source = 'typed'
					WHERE subject_id = ? AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL${soleActive}`,
					[name, subjectId],
				)) === 1
			);
		},
		async setSignInName(subjectId, signInName) {
			try {
				const changed = await run(
					"UPDATE people SET sign_in_name = ? WHERE subject_id = ?",
					[signInName.toLowerCase(), subjectId],
				);
				if (changed !== 1) throw new Error("No person has that subject.");
				return true;
			} catch (error) {
				if (isUniqueViolation(error)) return false;
				throw error;
			}
		},
		async touchSignedIn(personId) {
			await run("UPDATE people SET last_signed_in_at = ? WHERE person_id = ?", [
				nowSeconds(),
				personId,
			]);
		},
	};
}
