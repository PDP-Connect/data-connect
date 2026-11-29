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

import { randomBytes } from "node:crypto";
import type { QueryResultRow } from "pg";
import { getDb } from "../db.ts";
import type { OwnerPasswordVerifier } from "../owner-password-verifier.ts";
import { parseOwnerPasswordVerifier } from "../owner-password-verifier.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
	withPostgresTransaction,
} from "../postgres-storage.ts";

export interface PersonRecord {
	readonly createdAt: number;
	readonly hasRecoveryCode: boolean;
	/** True when the person has their own password verifier. False means the install's environment password is theirs. */
	readonly hasVerifier: boolean;
	readonly isAdmin: boolean;
	readonly lastSignedInAt: number | null;
	readonly name: string;
	readonly personId: string;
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
	person_id: string;
	sign_in_name: string | null;
	subject_id: string;
}

const PERSON_COLUMNS = `person_id, subject_id, name, sign_in_name, is_admin, created_at, last_signed_in_at,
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
		personId: row.person_id,
		signInName: row.sign_in_name,
		subjectId: row.subject_id,
	};
}

/** SQL is written with `?` placeholders; PostgreSQL wants `$n`. */
function forPostgres(sql: string): string {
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

export function newPersonId(): string {
	return `per_${randomBytes(9).toString("base64url")}`;
}

/** Steps of the owner adoption, named so a test can interrupt between them. */
export type AdoptionStep = "person_inserted" | "legacy_verifier_removed";

export interface AdoptInstallOwnerOptions {
	/** Called after each step inside the adoption transaction. Throwing aborts and rolls the whole adoption back. */
	readonly checkpoint?: (step: AdoptionStep) => void;
}

export interface NewPerson {
	readonly isAdmin: boolean;
	readonly name: string;
	readonly signInName: string | null;
	readonly subjectId: string;
	readonly verifier: OwnerPasswordVerifier | null;
}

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
	createPerson: (input: NewPerson) => Promise<PersonRecord>;
	findBySignInName: (signInName: string) => Promise<PersonRecord | null>;
	findBySubject: (subjectId: string) => Promise<PersonRecord | null>;
	list: () => Promise<readonly PersonRecord[]>;
	markInvitingAllowed: () => Promise<void>;
	readInvitingAllowedAt: () => Promise<number | null>;
	/**
	 * Spend the recovery code and set a new password in one step. Returns false
	 * when the code does not match (including a code already spent). Ends the
	 * person's sessions and owner tokens in the same transaction.
	 */
	recoverPassword: (input: RecoverPasswordInput) => Promise<boolean>;
	setRecoveryCodeHash: (
		subjectId: string,
		recoveryCodeHash: string,
	) => Promise<void>;
	/** Returns false when another person already uses the name. */
	setSignInName: (subjectId: string, signInName: string) => Promise<boolean>;
	touchSignedIn: (personId: string) => Promise<void>;
}

function isUniqueViolation(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return (
		code === "23505" ||
		code === "SQLITE_CONSTRAINT_UNIQUE" ||
		/UNIQUE constraint failed/u.test(String(error))
	);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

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
			const existing = await findOne("subject_id", subjectId);
			if (existing) return existing;
			const personId = newPersonId();
			const now = nowSeconds();
			const checkpoint = options.checkpoint ?? (() => undefined);
			if (isPostgresStorageBackend()) {
				await withPostgresTransaction(async (client) => {
					const legacy = (
						await client.query<{ verifier_json: string }>(
							"SELECT verifier_json FROM owner_password_verifier WHERE singleton = 1 FOR UPDATE",
						)
					).rows[0];
					const inserted = await client.query(
						`INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
             VALUES($1, $2, 'Admin', $3, 1, $4) ON CONFLICT(subject_id) DO NOTHING`,
						[personId, subjectId, legacy?.verifier_json ?? null, now],
					);
					if ((inserted.rowCount ?? 0) === 0) return;
					checkpoint("person_inserted");
					await client.query(
						"DELETE FROM owner_password_verifier WHERE singleton = 1",
					);
					checkpoint("legacy_verifier_removed");
				});
			} else {
				const database = getDb();
				database
					.transaction(() => {
						const legacy = database
							.prepare(
								"SELECT verifier_json FROM owner_password_verifier WHERE singleton = 1",
							)
							.get<{ verifier_json: string }>();
						const inserted = database
							.prepare(
								`INSERT OR IGNORE INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at)
                 VALUES(?, ?, 'Admin', ?, 1, ?)`,
							)
							.run(personId, subjectId, legacy?.verifier_json ?? null, now);
						if (inserted.changes === 0) return;
						checkpoint("person_inserted");
						database
							.prepare(
								"DELETE FROM owner_password_verifier WHERE singleton = 1",
							)
							.run();
						checkpoint("legacy_verifier_removed");
					})
					.immediate();
			}
			const adopted = await findOne("subject_id", subjectId);
			if (!adopted)
				throw new Error("The install owner could not be adopted as a person.");
			return adopted;
		},
		async count() {
			const row = await first<{ n: number | string }>(
				"SELECT COUNT(*) AS n FROM people",
			);
			return Number(row?.n ?? 0);
		},
		async createPerson(input) {
			const personId = newPersonId();
			const verifierJson = input.verifier
				? JSON.stringify(parseOwnerPasswordVerifier(input.verifier))
				: null;
			await run(
				`INSERT INTO people(person_id, subject_id, name, sign_in_name, verifier_json, is_admin, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
				[
					personId,
					input.subjectId,
					input.name,
					input.signInName?.toLowerCase() ?? null,
					verifierJson,
					input.isAdmin ? 1 : 0,
					nowSeconds(),
				],
			);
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
		async markInvitingAllowed() {
			await run(
				isPostgresStorageBackend()
					? `INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
             ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, EXCLUDED.inviting_allowed_at)`
					: `INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
             ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(inviting_allowed_at, excluded.inviting_allowed_at)`,
				[nowSeconds()],
			);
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
              WHERE person_id = $3 AND recovery_code_hash = $4 RETURNING subject_id`,
						[
							verifierJson,
							input.newRecoveryCodeHash,
							input.personId,
							input.recoveryCodeHash,
						],
					);
					const subject = claimed.rows[0]?.subject_id;
					if (!subject) return false;
					await client.query(
						"UPDATE owner_sessions SET revoked_at = $1 WHERE subject_id = $2 AND revoked_at IS NULL",
						[now, subject],
					);
					await client.query(
						"UPDATE tokens SET revoked = TRUE WHERE subject_id = $1 AND token_kind = 'owner' AND revoked = FALSE",
						[subject],
					);
					return true;
				});
			}
			const database = getDb();
			return database
				.transaction(() => {
					const claimed = database
						.prepare(
							`UPDATE people SET verifier_json = ?, recovery_code_hash = ?
                WHERE person_id = ? AND recovery_code_hash = ?`,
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
					database
						.prepare(
							"UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL",
						)
						.run(now, subject);
					database
						.prepare(
							"UPDATE tokens SET revoked = 1 WHERE subject_id = ? AND token_kind = 'owner' AND revoked = 0",
						)
						.run(subject);
					return true;
				})
				.immediate();
		},
		async setRecoveryCodeHash(subjectId, recoveryCodeHash) {
			const changed = await run(
				"UPDATE people SET recovery_code_hash = ? WHERE subject_id = ?",
				[recoveryCodeHash, subjectId],
			);
			if (changed !== 1) throw new Error("No person has that subject.");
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
