// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import type { OidcIdentity } from "../people-oidc.ts";
import { requireStorageScope, type StorageScope } from "../person-scope.ts";
import { isPostgresStorageBackend } from "../postgres-storage.ts";
import { createCredentialCipherFromEnv } from "./credential-encryption.ts";
import { type PeopleStore, sqlAll } from "./people-store.ts";

type Slot = "active" | "draft";

interface ProviderConfig {
	issuer: string;
	client_id: string;
	sealed_client_secret: string | null;
	label: string;
	revision: string;
	tested_person_id: string | null;
	tested_oidc_subject: string | null;
	tested_session_id_hash: string | null;
	tested_until: number | string | null;
	/** What the service said about the person who passed the test; kept only until the service is turned on. */
	tested_name: string | null;
	tested_contact: string | null;
}

/** What a sign-in service says about a person. Both are already trimmed and chosen (see `profileFromClaims`). */
type ServiceProfile = Pick<OidcIdentity, "contact" | "name">;

/**
 * Keep the service's contact for the person, and let its name be theirs unless they chose their own.
 * A name from the service follows the service on every sign-in; a name the person typed never changes;
 * a person still on the default name, or on the name an admin typed on their invitation, takes the service's
 * at once. Both updates find the person through
 * the identity, so they touch only the person who signed in.
 */
function profileUpdates(issuer: string, subject: string, profile: ServiceProfile): Array<[string, unknown[]]> {
	const updates: Array<[string, unknown[]]> = [[
		"UPDATE people_oidc_identities SET contact = COALESCE(?, contact) WHERE issuer = ? AND oidc_subject = ?",
		[profile.contact, issuer, subject],
	]];
	if (profile.name !== null) {
		updates.push([
			`UPDATE people SET name = ?, name_source = 'provider'
			WHERE person_id = (SELECT person_id FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?)
				AND name_source IN ('default', 'invite', 'provider') AND (name <> ? OR name_source <> 'provider')`,
			[profile.name, issuer, subject, profile.name],
		]);
	}
	return updates;
}

/** Record what the service said about a person who just signed in through it. */
export async function applyServiceProfile(identity: OidcIdentity): Promise<void> {
	for (const [sql, params] of profileUpdates(identity.issuer, identity.subject, identity)) {
		await sqlAll(`${sql} RETURNING 1 AS changed`, params);
	}
}

const activeAdmin = "is_admin = 1 AND removed_at IS NULL AND paused_at IS NULL";
const peopleDependingOnProvider = `FROM people p JOIN people_oidc_identities i ON i.person_id = p.person_id
	WHERE i.issuer = ? AND p.removed_at IS NULL AND p.verifier_json IS NULL AND p.subject_id <> ?`;

export async function listProviderOnlyNames(issuer: string, passwordBackedInstallOwner: string | null): Promise<string[]> {
	const rows = await sqlAll<{ name: string }>(
		`SELECT DISTINCT p.person_id, p.name ${peopleDependingOnProvider} ORDER BY p.name, p.person_id`,
		[issuer, passwordBackedInstallOwner ?? ""],
	);
	return rows.map(({ name }) => name);
}


export async function readOidcConfig(slot: Slot): Promise<ProviderConfig | null> {
	const [config] = await sqlAll<ProviderConfig>("SELECT * FROM people_oidc_config WHERE slot = ?", [slot]);
	return config ?? null;
}

export async function saveOidcDraft(actor: string, input: {
	issuer: string;
	clientId: string;
	clientSecret: string;
	label: string;
}): Promise<string | null> {
	const revision = randomUUID();
	const secret = input.clientSecret ? createCredentialCipherFromEnv().seal(input.clientSecret) : null;
	const rows = await sqlAll<{ revision: string }>(
		`INSERT INTO people_oidc_config(slot, revision, issuer, client_id, sealed_client_secret, label)
		SELECT 'draft', ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM people WHERE subject_id = ? AND ${activeAdmin})
		ON CONFLICT(slot) DO UPDATE SET revision = excluded.revision, issuer = excluded.issuer,
			client_id = excluded.client_id, sealed_client_secret = excluded.sealed_client_secret,
			label = excluded.label, tested_person_id = NULL, tested_oidc_subject = NULL, tested_session_id_hash = NULL, tested_until = NULL,
			tested_name = NULL, tested_contact = NULL
		RETURNING revision`,
		[revision, input.issuer, input.clientId, secret, input.label, actor],
	);
	return rows[0]?.revision ?? null;
}

export async function beginOidcTest(revision: string): Promise<ProviderConfig | null> {
	const [draft] = await sqlAll<ProviderConfig>(
		`UPDATE people_oidc_config SET revision = ?, tested_person_id = NULL, tested_oidc_subject = NULL,
			tested_session_id_hash = NULL, tested_until = NULL, tested_name = NULL, tested_contact = NULL
		WHERE slot = 'draft' AND revision = ? RETURNING *`,
		[randomUUID(), revision],
	);
	return draft ?? null;
}

export async function recordOidcTest(input: {
	revision: string;
	identity: OidcIdentity;
	personId: string;
	sessionHash: string;
	testedUntil: number;
}): Promise<boolean> {
	const { revision, identity, personId, sessionHash } = input;
	const rows = await sqlAll<{ revision: string }>(
		`UPDATE people_oidc_config SET tested_person_id = ?, tested_oidc_subject = ?, tested_session_id_hash = ?, tested_until = ?,
			tested_name = ?, tested_contact = ?
		WHERE slot = 'draft' AND revision = ? AND issuer = ?
			AND EXISTS (SELECT 1 FROM people WHERE person_id = ? AND ${activeAdmin})
			AND NOT EXISTS (SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ? AND person_id <> ?)
		RETURNING revision`,
		[personId, identity.subject, sessionHash, input.testedUntil, identity.name, identity.contact, revision, identity.issuer, personId, identity.issuer, identity.subject, personId],
	);
	return rows.length === 1;
}

/** The people who sign in through the active service, each with the contact the service gave for them. */
export async function listActiveOidcSubjects(revision: string, scope: StorageScope): Promise<Map<string, string | null>> {
	const rosterScope = requireStorageScope(scope);
	const personOnly = rosterScope.kind === "person";
	const rows = await sqlAll<{ subject_id: string; contact: string | null }>(
		`SELECT DISTINCT p.subject_id, i.contact FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer
		JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ?${personOnly ? " AND p.subject_id = ?" : ""}`,
		personOnly ? [revision, rosterScope.personId] : [revision],
	);
	return new Map(rows.map(({ subject_id, contact }) => [subject_id, contact]));
}

export async function hasActiveOidcLink(revision: string, subjectId: string): Promise<boolean> {
	const [link] = await sqlAll(
		`SELECT 1 FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer
		JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND p.subject_id = ?
			AND ${activeAdmin} LIMIT 1`,
		[revision, subjectId],
	);
	return Boolean(link);
}

export async function findOidcPersonSubject(identity: Pick<OidcIdentity, "issuer" | "subject">, revision: string): Promise<string | null> {
	const [person] = await sqlAll<{ subject_id: string }>(
		`SELECT p.subject_id FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND i.issuer = ? AND i.oidc_subject = ?
			AND p.removed_at IS NULL AND p.paused_at IS NULL`,
		[revision, identity.issuer, identity.subject],
	);
	return person?.subject_id ?? null;
}

export async function isOidcIdentityLinked(identity: Pick<OidcIdentity, "issuer" | "subject">): Promise<boolean> {
	const [link] = await sqlAll("SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?", [identity.issuer, identity.subject]);
	return Boolean(link);
}

export async function enableOidc(people: PeopleStore, input: {
	revision: string;
	personId: string;
	sessionHash: string;
	passwordBackedInstallOwner: string | null;
}): Promise<"enabled" | "stale" | "identity_taken" | "provider_only_people"> {
	// Lock the config first, the same order used by provider invitation redemption.
	return people.withPeopleWriteFence(["people_oidc_config", "people", "people_oidc_identities"], async (tx) => {
		const [draft] = await tx.query<ProviderConfig>(
			`SELECT c.* FROM people_oidc_config c JOIN people p ON p.person_id = c.tested_person_id
			WHERE c.slot = 'draft' AND c.revision = ? AND c.tested_person_id = ? AND c.tested_session_id_hash = ?
				AND ${activeAdmin}`, [input.revision, input.personId, input.sessionHash],
		);
		if (!draft?.tested_oidc_subject) {
			// A repeat of an Enable whose answer was lost: the active config is this revision, enabled from this
			// same session by this admin (activation keeps the session's hash as its proof). Any other admin,
			// session or revision is stale.
			const [enabled] = await tx.query(
				`SELECT 1 FROM people_oidc_config c JOIN owner_sessions s ON s.id_hash = c.tested_session_id_hash
				JOIN people p ON p.subject_id = s.subject_id
				WHERE c.slot = 'active' AND c.revision = ? AND c.tested_session_id_hash = ? AND p.person_id = ?
					AND ${activeAdmin}`, [input.revision, input.sessionHash, input.personId],
			);
			return enabled ? "enabled" : "stale";
		}
		// Lock the exact session after config and People. Check both lifetimes
		// after acquiring the lock so a wait cannot extend either one.
		const sessionLock = isPostgresStorageBackend() ? "FOR UPDATE OF s" : "";
		const [session] = await tx.query<{ expires_at: number | string; revoked_at: number | string | null }>(
			`SELECT s.expires_at, s.revoked_at FROM owner_sessions s JOIN people p ON p.subject_id = s.subject_id
			 WHERE s.id_hash = ? AND p.person_id = ? ${sessionLock}`,
			[input.sessionHash, input.personId],
		);
		const now = Date.now();
		if (!session || session.revoked_at !== null || Number(session.expires_at) <= Math.floor(now / 1000) ||
			Number(draft.tested_until) <= now) return "stale";
		const [linked] = await tx.query<{ person_id: string }>(
			"SELECT person_id FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?",
			[draft.issuer, draft.tested_oidc_subject],
		);
		if (linked && linked.person_id !== input.personId) return "identity_taken";
		const [active] = await tx.query<{ issuer: string; client_id: string }>(
			"SELECT issuer, client_id FROM people_oidc_config WHERE slot = 'active'",
		);
		// A new client registration can use a different OIDC pairwise subject sector.
		if (active && (active.issuer !== draft.issuer || active.client_id !== draft.client_id)) {
			const [dependent] = await tx.query(
				`SELECT 1 ${peopleDependingOnProvider} LIMIT 1`,
				[active.issuer, input.passwordBackedInstallOwner ?? ""],
			);
			if (dependent) return "provider_only_people";
		}
		if (active && active.issuer !== draft.issuer) {
			await tx.exec("DELETE FROM people_oidc_identities WHERE issuer = ?", [active.issuer]);
		}
		await tx.exec(
			"DELETE FROM people_oidc_identities WHERE issuer = ? AND person_id = ? AND oidc_subject <> ?",
			[draft.issuer, input.personId, draft.tested_oidc_subject],
		);
		await tx.exec(
			`INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id) VALUES (?, ?, ?)
			ON CONFLICT(issuer, oidc_subject) DO NOTHING`, [draft.issuer, draft.tested_oidc_subject, input.personId],
		);
		// Linking is the first sign-in through the service: take what it said about this person now.
		for (const [sql, params] of profileUpdates(draft.issuer, draft.tested_oidc_subject, {
			contact: draft.tested_contact, name: draft.tested_name,
		})) await tx.exec(sql, params);
		await tx.exec("DELETE FROM people_oidc_config WHERE slot = 'active'");
		await tx.exec(
			// The session's hash stays as the proof of who enabled it, for a repeat whose answer was lost. Without
			// tested_person_id the active config never reads as "tested" (owner-provider-routes.ts configView).
			`UPDATE people_oidc_config SET slot = 'active', tested_person_id = NULL, tested_oidc_subject = NULL,
				tested_until = NULL, tested_name = NULL, tested_contact = NULL WHERE slot = 'draft'`,
		);
		return "enabled";
	});
}
