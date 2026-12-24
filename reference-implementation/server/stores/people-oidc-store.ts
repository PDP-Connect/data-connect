// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";
import { fetchServicePicture, type FetchServicePictureOptions, type OidcIdentity } from "../people-oidc.ts";
import { type PersonScope, requirePersonScope, requireStorageScope, type StorageScope } from "../person-scope.ts";
import { isPostgresStorageBackend } from "../postgres-storage.ts";
import { createCredentialCipherFromEnv } from "./credential-encryption.ts";
import { isoNow, storedGroups, UPSERT_LINKED_LAST_GROUPS_SQL } from "./people-admission-sql.ts";
import { ACTIVE_ADMIN, activeAdminWhere, activePersonWhere, type FenceTransaction, canSignInWithPassword, type PeopleStore, type PersonRecord, sqlAll } from "./people-store.ts";
import type { FirstPasswordFence } from "./owner-password-verifier-store.ts";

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
	/** The groups the test sign-in sent (`storedGroups`). They are the tested account's: kept here, apart from anyone's
	 * groups at the active service, until Enable links that account to the admin. */
	tested_groups_json: string | null;
}

/** What a sign-in service says about a person. Both are already trimmed and chosen (see `profileFromClaims`). */
type ServiceProfile = Pick<OidcIdentity, "contact" | "name">;

/** The link a sign-in through the service just proved: its subject at the issuer, the person, the active revision. */
type ProvenLink = { readonly issuer: string; readonly subject: string; readonly personId: string; readonly revision: string };

/**
 * Keep the service's contact and latest name on the link, and let its name be theirs unless they chose their own.
 * The name on the link is kept even under a typed name, so the person can go back to it; a sign-in with no
 * name claim keeps the last one, as with contact.
 * A name from the service follows the service on every sign-in; a name the person typed never changes;
 * a person still on the default name, or on the name an admin typed on their invitation, takes the service's
 * at once. Each update is fenced, in its own statement, by the link the sign-in proved: it lands only while that
 * subject is still this person's link under the active client of that revision. A link taken out, moved to someone
 * else or replaced by a client change since the sign-in changes nobody.
 */
function profileUpdates(link: ProvenLink, profile: ServiceProfile): Array<[string, unknown[]]> {
	const current = `issuer = ? AND oidc_subject = ? AND person_id = ? AND client_id = (
		SELECT c.client_id FROM people_oidc_config c WHERE c.slot = 'active' AND c.revision = ? AND c.issuer = ?
	)`;
	const fence = [link.issuer, link.subject, link.personId, link.revision, link.issuer];
	const updates: Array<[string, unknown[]]> = [[
		`UPDATE people_oidc_identities SET contact = COALESCE(?, contact), name = COALESCE(?, name) WHERE ${current}`,
		[profile.contact, profile.name, ...fence],
	]];
	if (profile.name !== null) {
		updates.push([
			`UPDATE people SET name = ?, name_source = 'provider'
			WHERE person_id = ? AND EXISTS (SELECT 1 FROM people_oidc_identities WHERE ${current})
				AND name_source IN ('default', 'invite', 'provider') AND (name <> ? OR name_source <> 'provider')`,
			[profile.name, link.personId, ...fence, profile.name],
		]);
	}
	return updates;
}

/** Record what the service said about the person it just signed in, through the link that sign-in proved. */
export async function applyServiceProfile(
	identity: OidcIdentity,
	person: PersonRecord,
	revision: string,
	pictureFetch: FetchServicePictureOptions = {},
): Promise<void> {
	const link = { issuer: identity.issuer, subject: identity.subject, personId: person.personId, revision };
	for (const [sql, params] of profileUpdates(link, identity)) {
		await sqlAll(`${sql} RETURNING 1 AS changed`, params);
	}
	await applyServicePicture(link, identity.picture ?? null, pictureFetch);
}

/**
 * Keep the person's picture from the service. Fetched only when the claim URL differs from the one stored for
 * the link; a missing claim or a failed fetch keeps the last picture and never blocks sign-in. The read and the
 * write are fenced by the same proven link as the profile updates.
 */
async function applyServicePicture(
	link: ProvenLink,
	picture: string | null,
	pictureFetch: FetchServicePictureOptions,
): Promise<void> {
	if (!picture) return;
	try {
		const current = `issuer = ? AND oidc_subject = ? AND person_id = ? AND client_id = (
			SELECT c.client_id FROM people_oidc_config c WHERE c.slot = 'active' AND c.revision = ? AND c.issuer = ?
		)`;
		const fence = [link.issuer, link.subject, link.personId, link.revision, link.issuer];
		const [stored] = await sqlAll<{ picture_url: string | null }>(
			`SELECT picture_url FROM people_oidc_identities WHERE ${current}`,
			fence,
		);
		if (!stored || stored.picture_url === picture) return;
		const fetched = await fetchServicePicture(picture, pictureFetch);
		if (!fetched) return;
		await sqlAll(
			`UPDATE people_oidc_identities SET picture_url = ?, picture_content_type = ?, picture_base64 = ?
			 WHERE ${current} RETURNING 1 AS changed`,
			[picture, fetched.contentType, fetched.bytes.toString("base64"), ...fence],
		);
	} catch {
		// A picture is decoration: no failure here may block or fail the sign-in that proved the link.
	}
}

/**
 * A person's stored service picture, as the viewer may see it: their own, or anyone's when the viewer is an
 * active admin. Null when the person has none or the viewer may not see it, so the two look the same.
 */
export async function readServicePicture(
	viewer: PersonScope,
	personId: string,
): Promise<{ bytes: Buffer; contentType: string } | null> {
	const { personId: viewerSubject } = requirePersonScope(viewer);
	const [row] = await sqlAll<{ picture_content_type: string | null; picture_base64: string | null }>(
		`SELECT i.picture_content_type, i.picture_base64 FROM people_oidc_identities i
		 JOIN people v ON v.subject_id = ? AND ${activePersonWhere("v")}
		 WHERE i.person_id = ? AND i.picture_base64 IS NOT NULL AND i.picture_content_type IS NOT NULL
			AND (v.person_id = i.person_id OR ${activeAdminWhere("v")})`,
		[viewerSubject, personId],
	);
	if (!row?.picture_base64 || !row.picture_content_type) return null;
	return { bytes: Buffer.from(row.picture_base64, "base64"), contentType: row.picture_content_type };
}

/**
 * The active service's latest name for this person and the service's configured label, from their link to it.
 * Null when they have no link to the active service, or it has never given a name.
 */
export async function readLinkedServiceName(scope: PersonScope): Promise<{ name: string; label: string } | null> {
	const { personId: subjectId } = requirePersonScope(scope);
	const [row] = await sqlAll<{ name: string; label: string }>(
		`SELECT i.name, c.label FROM people p
		JOIN people_oidc_identities i ON i.person_id = p.person_id
		JOIN people_oidc_config c ON c.slot = 'active' AND c.issuer = i.issuer AND c.client_id = i.client_id
		WHERE p.subject_id = ? AND i.name IS NOT NULL`,
		[subjectId],
	);
	return row ?? null;
}

/**
 * Go back to the service's name: the person's name becomes the latest one on their link to the active
 * service and follows it again (`provider`), in one statement, so a link or service change since the page
 * loaded cannot write a stale name. `no_service_name` when the active service has given them no name;
 * `person_unavailable` when no live person has that subject (or, with `onlyWhileSoleActivePerson`, when
 * they are no longer the install's only active person).
 */
export async function useOwnServiceName(
	scope: PersonScope,
	options: { readonly onlyWhileSoleActivePerson?: boolean } = {},
): Promise<"ok" | "no_service_name" | "person_unavailable"> {
	const { personId: subjectId } = requirePersonScope(scope);
	const soleActive = options.onlyWhileSoleActivePerson
		? " AND (SELECT COUNT(*) FROM people WHERE removed_at IS NULL AND paused_at IS NULL) = 1"
		: "";
	const linkedName = `SELECT i.name FROM people_oidc_identities i
		JOIN people_oidc_config c ON c.slot = 'active' AND c.issuer = i.issuer AND c.client_id = i.client_id
		WHERE i.person_id = people.person_id AND i.name IS NOT NULL`;
	const changed = await sqlAll(
		`UPDATE people SET name = (${linkedName}), name_source = 'provider'
		WHERE subject_id = ? AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL${soleActive}
			AND EXISTS (${linkedName}) RETURNING subject_id`,
		[subjectId],
	);
	if (changed.length === 1) return "ok";
	const [person] = await sqlAll(
		`SELECT subject_id FROM people
		WHERE subject_id = ? AND removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL${soleActive}`,
		[subjectId],
	);
	return person ? "no_service_name" : "person_unavailable";
}

const activeAdmin = ACTIVE_ADMIN;
/** The client of the active configuration with the revision given as the next parameter. */
const activeClientSql = "(SELECT client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ?)";
/**
 * People who reach the install only through this provider: linked to it, and
 * with no way in by password. "No way in by password" is the sign-in page's own
 * rule (`canSignInWithPassword`), applied to what is stored, so a person who has
 * a password but no sign-in name, in an install of several people, counts too:
 * the password page could not find them.
 */
/** A provider registration: the issuer and the client the household signs in with. Links belong to one registration. */
type ProviderRegistration = { readonly issuer: string; readonly client_id: string };
type Query = <T extends QueryResultRow>(sql: string, params: readonly unknown[]) => Promise<T[]>;

type ProviderDependentRow = { person_id: string; name: string; has_verifier: number | boolean; sign_in_name: string | null };
const dependentProviderSql = `SELECT DISTINCT p.person_id, p.name, p.sign_in_name, (p.verifier_json IS NOT NULL) AS has_verifier
			FROM people p JOIN people_oidc_identities i ON i.person_id = p.person_id
			WHERE i.issuer = ? AND (i.client_id = ? OR i.client_id IS NULL) AND p.removed_at IS NULL AND p.subject_id <> ?`;

function providerOnly(linked: ProviderDependentRow[], peopleCount: number) {
	return linked
		.filter((person) => !canSignInWithPassword({ hasVerifier: Boolean(person.has_verifier), signInName: person.sign_in_name }, peopleCount))
		.sort((a, b) => a.name.localeCompare(b.name) || a.person_id.localeCompare(b.person_id));
}

function* peopleDependingOnProviderSteps(registration: ProviderRegistration, passwordBackedInstallOwner: string | null) {
	const linked = yield* providerQuery<ProviderDependentRow>(dependentProviderSql, [registration.issuer, registration.client_id, passwordBackedInstallOwner ?? ""]);
	const [count] = yield* providerQuery<{ n: number | string }>("SELECT COUNT(*) AS n FROM people", []);
	return providerOnly(linked, Number(count?.n ?? 0));
}

async function peopleDependingOnProvider(query: Query, registration: ProviderRegistration, passwordBackedInstallOwner: string | null) {
	const [linked, [count]] = await Promise.all([
		query<ProviderDependentRow>(
			dependentProviderSql,
			[registration.issuer, registration.client_id, passwordBackedInstallOwner ?? ""],
		),
		query<{ n: number | string }>("SELECT COUNT(*) AS n FROM people", []),
	]);
	return providerOnly(linked, Number(count?.n ?? 0));
}

export async function listProviderOnlyNames(registration: ProviderRegistration, passwordBackedInstallOwner: string | null): Promise<string[]> {
	return (await peopleDependingOnProvider((sql, params) => sqlAll(sql, params), registration, passwordBackedInstallOwner)).map(({ name }) => name);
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
			tested_name = NULL, tested_contact = NULL, tested_groups_json = NULL
		RETURNING revision`,
		[revision, input.issuer, input.clientId, secret, input.label, actor],
	);
	return rows[0]?.revision ?? null;
}

export async function beginOidcTest(revision: string): Promise<ProviderConfig | null> {
	const [draft] = await sqlAll<ProviderConfig>(
		`UPDATE people_oidc_config SET revision = ?, tested_person_id = NULL, tested_oidc_subject = NULL,
			tested_session_id_hash = NULL, tested_until = NULL, tested_name = NULL, tested_contact = NULL, tested_groups_json = NULL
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
			tested_name = ?, tested_contact = ?, tested_groups_json = ?
		WHERE slot = 'draft' AND revision = ? AND issuer = ?
			AND EXISTS (SELECT 1 FROM people WHERE person_id = ? AND ${activeAdmin})
			AND NOT EXISTS (
				SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ? AND person_id <> ?
					AND client_id = (SELECT d.client_id FROM people_oidc_config d WHERE d.slot = 'draft' AND d.revision = ?)
			)
		RETURNING revision`,
		[
			personId, identity.subject, sessionHash, input.testedUntil, identity.name, identity.contact,
			identity.groups ? storedGroups(identity.groups) : null,
			revision, identity.issuer, personId, identity.issuer, identity.subject, personId, revision,
		],
	);
	return rows.length === 1;
}

/**
 * The people with a link at the active service, each with the contact the service gave for them and whether the link
 * is proven. A link made before links carried a client has none: it is proven only by its person signing in.
 */
export async function listActiveOidcSubjects(revision: string, scope: StorageScope): Promise<Map<string, { contact: string | null; proven: boolean; hasPicture: boolean }>> {
	const rosterScope = requireStorageScope(scope);
	const personOnly = rosterScope.kind === "person";
	const rows = await sqlAll<{ subject_id: string; contact: string | null; proven: number | boolean; has_picture: number | boolean }>(
		`SELECT DISTINCT p.subject_id, i.contact, (i.client_id IS NOT NULL) AS proven, (i.picture_base64 IS NOT NULL) AS has_picture FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND (i.client_id = c.client_id OR i.client_id IS NULL)
		JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ?${personOnly ? " AND p.subject_id = ?" : ""}`,
		personOnly ? [revision, rosterScope.personId] : [revision],
	);
	return new Map(rows.map(({ subject_id, contact, proven, has_picture }) => [subject_id, { contact, proven: Boolean(proven), hasPicture: Boolean(has_picture) }]));
}

export async function hasActiveOidcLink(revision: string, subjectId: string): Promise<boolean> {
	const [link] = await sqlAll(
		`SELECT 1 FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id = c.client_id
		JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND p.subject_id = ?
			AND ${activeAdmin} LIMIT 1`,
		[revision, subjectId],
	);
	return Boolean(link);
}

/** Whether this person, of any role, already has a sign-in at the active provider. */
export async function isPersonLinkedToActiveOidc(revision: string, person: PersonRecord): Promise<boolean> {
	const [link] = await sqlAll(
		`SELECT 1 FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id = c.client_id
		WHERE c.slot = 'active' AND c.revision = ? AND i.person_id = ? LIMIT 1`,
		[revision, person.personId],
	);
	return Boolean(link);
}

/** Whether this person has a link at the active service that no sign-in has proven yet (see `listActiveOidcSubjects`). */
export async function isPersonWaitingOnActiveOidc(revision: string, person: PersonRecord): Promise<boolean> {
	const [link] = await sqlAll(
		`SELECT 1 FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id IS NULL
		WHERE c.slot = 'active' AND c.revision = ? AND i.person_id = ? LIMIT 1`,
		[revision, person.personId],
	);
	return Boolean(link);
}

/**
 * Who the service just signed in. A link with no client counts here, and only here: the signed answer is from the active
 * client, so a link holding that very subject is that client's. The session write stamps it (`createSession`).
 */
export async function findOidcLoginSubject(identity: Pick<OidcIdentity, "issuer" | "subject">, revision: string): Promise<string | null> {
	const [person] = await sqlAll<{ subject_id: string }>(
		`SELECT p.subject_id FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND (i.client_id = c.client_id OR i.client_id IS NULL)
		JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND i.issuer = ? AND i.oidc_subject = ?
			AND p.removed_at IS NULL AND p.paused_at IS NULL`,
		[revision, identity.issuer, identity.subject],
	);
	return person?.subject_id ?? null;
}

export async function findOidcPersonSubject(identity: Pick<OidcIdentity, "issuer" | "subject">, revision: string): Promise<string | null> {
	const [person] = await sqlAll<{ subject_id: string }>(
		`SELECT p.subject_id FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id = c.client_id JOIN people p ON p.person_id = i.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND i.issuer = ? AND i.oidc_subject = ?
			AND ${activePersonWhere("p")}`,
		[revision, identity.issuer, identity.subject],
	);
	return person?.subject_id ?? null;
}

export async function isOidcIdentityLinked(identity: Pick<OidcIdentity, "issuer" | "subject">): Promise<boolean> {
	// A link made under another client names no one under the active one. A link with no client is its person's until
	// proven, as at sign-in (`findOidcLoginSubject`).
	const [link] = await sqlAll(
		`SELECT 1 FROM people_oidc_identities i JOIN people_oidc_config c ON c.slot = 'active' AND c.issuer = i.issuer
			AND (c.client_id = i.client_id OR i.client_id IS NULL)
		WHERE i.issuer = ? AND i.oidc_subject = ?`,
		[identity.issuer, identity.subject],
	);
	return Boolean(link);
}

export async function enableOidc(people: PeopleStore, input: {
	revision: string;
	personId: string;
	sessionHash: string;
	passwordBackedInstallOwner: string | null;
}): Promise<"enabled" | "stale" | "identity_taken" | "provider_only_people"> {
	// Lock the config first, the same order used by provider invitation redemption.
	return runProviderWriteFence(people, function* () {
		const [draft] = yield* providerQuery<ProviderConfig>(
			`SELECT c.* FROM people_oidc_config c JOIN people p ON p.person_id = c.tested_person_id
			WHERE c.slot = 'draft' AND c.revision = ? AND c.tested_person_id = ? AND c.tested_session_id_hash = ?
				AND ${activeAdmin}`, [input.revision, input.personId, input.sessionHash],
		);
		if (!draft?.tested_oidc_subject) {
			// A repeat of an Enable whose answer was lost: the active config is this revision, enabled from this
			// same session by this admin (activation keeps the session's hash as its proof). Any other admin,
			// session or revision is stale.
			const [enabled] = yield* providerQuery(
				`SELECT 1 FROM people_oidc_config c JOIN owner_sessions s ON s.id_hash = c.tested_session_id_hash
				JOIN people p ON p.subject_id = s.subject_id
				WHERE c.slot = 'active' AND c.revision = ? AND c.tested_session_id_hash = ? AND p.person_id = ?
					AND ${activeAdmin}`, [input.revision, input.sessionHash, input.personId],
			);
			return enabled ? "enabled" as const : "stale" as const;
		}
		// Lock the exact session after config and People. Check both lifetimes
		// after acquiring the lock so a wait cannot extend either one.
		const sessionLock = isPostgresStorageBackend() ? "FOR UPDATE OF s" : "";
		const [session] = yield* providerQuery<{ expires_at: number | string; revoked_at: number | string | null }>(
			`SELECT s.expires_at, s.revoked_at FROM owner_sessions s JOIN people p ON p.subject_id = s.subject_id
			 WHERE s.id_hash = ? AND p.person_id = ? ${sessionLock}`,
			[input.sessionHash, input.personId],
		);
		const now = Date.now();
		if (!session || session.revoked_at !== null || Number(session.expires_at) <= Math.floor(now / 1000) ||
			Number(draft.tested_until) <= now) return "stale" as const;
		const [linked] = yield* providerQuery<{ person_id: string }>(
			"SELECT person_id FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ? AND client_id = ?",
			[draft.issuer, draft.tested_oidc_subject, draft.client_id],
		);
		if (linked && linked.person_id !== input.personId) return "identity_taken" as const;
		const [active] = yield* providerQuery<ProviderRegistration>(
			"SELECT issuer, client_id FROM people_oidc_config WHERE slot = 'active'", [],
		);
		// A new client registration can use a different OIDC pairwise subject sector, so what was linked under the old
		// one names no one under the new one. Each link carries the client it was made under, which survives turning
		// the provider off, so every route to a new client is covered by one rule: after the check that nobody is left
		// with only the provider, every link not made under the registration being turned on goes. Each person then
		// links again with their password; nothing is matched by email. A link from before links carried a client is
		// kept while the active client stays the same: the person's next sign-in through the service proves it.
		const clientChanges = active !== undefined && (active.issuer !== draft.issuer || active.client_id !== draft.client_id);
		if (clientChanges && (yield* peopleDependingOnProviderSteps(active, input.passwordBackedInstallOwner)).length > 0) {
			return "provider_only_people" as const;
		}
		yield* providerExec(
			`DELETE FROM people_oidc_identities WHERE issuer <> ? OR client_id <> ?${clientChanges ? " OR client_id IS NULL" : ""}`,
			[draft.issuer, draft.client_id],
		);
		yield* providerExec(
			"DELETE FROM people_oidc_identities WHERE issuer = ? AND person_id = ? AND oidc_subject <> ?",
			[draft.issuer, input.personId, draft.tested_oidc_subject],
		);
		yield* providerExec(
			`INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)
			ON CONFLICT(issuer, oidc_subject) DO NOTHING`, [draft.issuer, draft.tested_oidc_subject, input.personId, draft.client_id],
		);
		yield* providerExec("DELETE FROM people_oidc_config WHERE slot = 'active'", []);
		yield* providerExec(
			// The session's hash stays as the proof of who enabled it, for a repeat whose answer was lost. Without
			// tested_person_id the active config never reads as "tested" (owner-provider-routes.ts configView).
			`UPDATE people_oidc_config SET slot = 'active', tested_person_id = NULL, tested_oidc_subject = NULL,
				tested_until = NULL, tested_name = NULL, tested_contact = NULL, tested_groups_json = NULL WHERE slot = 'draft'`, [],
		);
		// Linking is the first sign-in through the service: take what it said about this person now, through the link
		// just made (a subject already someone else's link stays theirs, and their name with it).
		const link = { issuer: draft.issuer, subject: draft.tested_oidc_subject, personId: input.personId, revision: draft.revision };
		for (const [sql, params] of profileUpdates(link, { contact: draft.tested_contact, name: draft.tested_name })) {
			yield* providerExec(sql, params);
		}
		// The groups that sign-in sent become this admin's, through the same link at the revision now active: never
		// before, so a test cannot change what the active service showed about anyone.
		if (draft.tested_groups_json !== null) {
			yield* providerExec(UPSERT_LINKED_LAST_GROUPS_SQL, [
				input.personId, draft.tested_oidc_subject, draft.tested_groups_json, isoNow(), draft.revision, draft.issuer,
				draft.tested_oidc_subject, input.personId,
			]);
		}
		return "enabled" as const;
	});
}

/**
 * Turn the provider off. The check that nobody is left with no way in is made
 * inside the fence, so a person who joins through the provider while the admin
 * is deciding is counted. People already linked keep their link: turning the
 * same provider on again gives them back their sign-in without asking twice.
 */
export async function disableOidc(people: PeopleStore, input: {
	revision: string;
	/** The admin who asked, and the session they asked with: both are checked again inside the fence. */
	admin: PersonRecord;
	sessionHash: string;
	passwordBackedInstallOwner: string | null;
}): Promise<"disabled" | "stale" | "admin_required" | "provider_only_people"> {
	return runProviderWriteFence(people, function* () {
		// Same order as enable: config, People, then the exact session. An admin demoted, paused, removed or signed
		// out while the request waited cannot turn sign-in off for everyone.
		const [admin] = yield* providerQuery<{ person_id: string }>(
			`SELECT person_id FROM people WHERE person_id = ? AND ${activeAdmin}`, [input.admin.personId],
		);
		if (!admin) return "admin_required" as const;
		const sessionLock = isPostgresStorageBackend() ? "FOR UPDATE OF s" : "";
		const [session] = yield* providerQuery<{ expires_at: number | string; revoked_at: number | string | null }>(
			`SELECT s.expires_at, s.revoked_at FROM owner_sessions s WHERE s.id_hash = ? AND s.subject_id = ? ${sessionLock}`,
			[input.sessionHash, input.admin.subjectId],
		);
		if (!session || session.revoked_at !== null || Number(session.expires_at) <= Math.floor(Date.now() / 1000)) {
			return "admin_required" as const;
		}
		const [active] = yield* providerQuery<ProviderRegistration>(
			"SELECT issuer, client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ?", [input.revision],
		);
		if (!active) return "stale" as const;
		if ((yield* peopleDependingOnProviderSteps(active, input.passwordBackedInstallOwner)).length > 0) return "provider_only_people" as const;
		yield* providerExec("DELETE FROM people_oidc_config WHERE slot = 'active' AND revision = ?", [input.revision]);
		return "disabled" as const;
	});
}

/**
 * Take the active provider out of a person's own sign-in. Only someone who
 * also has a password can: anyone else would be left with no way in. The check
 * is made inside the fence with the removal.
 */
type ProviderStep = { readonly kind: "query" | "exec"; readonly sql: string; readonly params: readonly unknown[] };
type ProviderSteps<T> = Generator<ProviderStep, T, unknown>;

function* providerQuery<T extends QueryResultRow>(sql: string, params: readonly unknown[]): ProviderSteps<T[]> {
	return (yield { kind: "query", sql, params }) as T[];
}

function* providerExec(sql: string, params: readonly unknown[]): ProviderSteps<void> {
	yield { kind: "exec", sql, params };
}

async function runAsyncProviderSteps<T>(tx: FenceTransaction, steps: ProviderSteps<T>): Promise<T> {
	let step = steps.next();
	while (!step.done) {
		const { kind, sql, params } = step.value;
		// biome-ignore lint/performance/noAwaitInLoops: Later checks depend on previous reads inside the transaction.
		const result = kind === "query" ? await tx.query(sql, params) : await tx.exec(sql, params);
		step = steps.next(result);
	}
	return step.value;
}

function runProviderWriteFence<T>(people: PeopleStore, makeSteps: () => ProviderSteps<T>): Promise<T> {
	if (isPostgresStorageBackend()) {
		return people.withPeopleWriteFence(
			["people_oidc_config", "people", "people_oidc_identities"],
			(tx) => runAsyncProviderSteps(tx, makeSteps()),
		);
	}
	// The synchronous driver never returns to the event loop between a read and its write.
	return people.withSqliteWriteFence((tx) => {
		const steps = makeSteps();
		let step = steps.next();
		while (!step.done) {
			const { kind, sql, params } = step.value;
			step = steps.next(kind === "query" ? tx.query(sql, params) : tx.exec(sql, params));
		}
		return step.value;
	});
}

export async function unlinkOidcIdentity(people: PeopleStore, input: {
	revision: string;
	/** The signed-in person taking the provider out of their own sign-in, and the session they asked with. */
	person: PersonRecord;
	sessionHash: string;
	/** The install owner's password lives outside the people table; their subject counts as having one. */
	passwordBackedInstallOwner: string | null;
}): Promise<"unlinked" | "stale" | "not_linked" | "no_other_way_in" | "session_ended"> {
	return runProviderWriteFence(people, function* () {
		const [active] = yield* providerQuery<ProviderRegistration>(
			"SELECT issuer, client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ?", [input.revision],
		);
		if (!active) return "stale" as const;
		const [stored] = yield* providerQuery<{ person_id: string; has_password: number | boolean; sign_in_name: string | null }>(
			`SELECT person_id, sign_in_name, (verifier_json IS NOT NULL) AS has_password FROM people
			 WHERE person_id = ? AND removed_at IS NULL AND paused_at IS NULL`, [input.person.personId],
		);
		if (!stored) return "stale" as const;
		// The exact session, locked after config and People as in link and turn-off: a sign-out cannot land between
		// this read and the delete.
		const sessionLock = isPostgresStorageBackend() ? "FOR UPDATE OF s" : "";
		const [session] = yield* providerQuery<{ expires_at: number | string; revoked_at: number | string | null }>(
			`SELECT s.expires_at, s.revoked_at FROM owner_sessions s WHERE s.id_hash = ? AND s.subject_id = ? ${sessionLock}`,
			[input.sessionHash, input.person.subjectId],
		);
		if (!session || session.revoked_at !== null || Number(session.expires_at) <= Math.floor(Date.now() / 1000)) {
			return "session_ended" as const;
		}
		const [linked] = yield* providerQuery(
			"SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND client_id = ? AND person_id = ?", [active.issuer, active.client_id, stored.person_id],
		);
		if (!linked) return "not_linked" as const;
		// Their password has to be usable, not merely stored: the same rule as turning the provider off or changing
		// its client, so a person the password page could not find is not left with no way in.
		const [count] = yield* providerQuery<{ n: number | string }>("SELECT COUNT(*) AS n FROM people", []);
		const canUsePassword = canSignInWithPassword(
			{ hasVerifier: Boolean(stored.has_password), signInName: stored.sign_in_name }, Number(count?.n ?? 0),
		);
		if (!(canUsePassword || input.person.subjectId === input.passwordBackedInstallOwner)) return "no_other_way_in" as const;
		yield* providerExec("DELETE FROM people_oidc_identities WHERE issuer = ? AND person_id = ?", [active.issuer, stored.person_id]);
		return "unlinked" as const;
	});
}

interface ProviderProof {
	revision: string;
	identity: OidcIdentity;
	subjectId: string;
	sessionHash: string;
	/** Epoch ms, on the server's clock, when the attempt's password proof runs out. The write refuses at or past it. */
	deadline: number;
}

/**
 * The checks every write that rests on a provider confirmation makes inside its fence, in one order: the proof has
 * not run out, the provider is still the one configured, the person is active, and the session that asked is live.
 * The session row stays locked (PostgreSQL) so a sign-out cannot land between these reads and the write.
 */
function* checkLiveProviderProofSteps(
	input: ProviderProof,
): ProviderSteps<"expired" | "stale" | "person_unavailable" | { personId: string; sessionEndsAt: number }> {
	// Checked inside the fence, after any wait for it, so waiting cannot extend the proof.
	if (Date.now() >= input.deadline) return "expired";
	const [active] = yield* providerQuery<{ issuer: string }>(
		"SELECT issuer FROM people_oidc_config WHERE slot = 'active' AND revision = ? AND issuer = ?",
		[input.revision, input.identity.issuer],
	);
	if (!active) return "stale";
	const [person] = yield* providerQuery<{ person_id: string }>(
		"SELECT person_id FROM people WHERE subject_id = ? AND removed_at IS NULL AND paused_at IS NULL",
		[input.subjectId],
	);
	if (!person) return "person_unavailable";
	const sessionLock = isPostgresStorageBackend() ? "FOR UPDATE OF s" : "";
	const [session] = yield* providerQuery<{ expires_at: number | string; revoked_at: number | string | null }>(
		`SELECT s.expires_at, s.revoked_at FROM owner_sessions s WHERE s.id_hash = ? AND s.subject_id = ? ${sessionLock}`,
		[input.sessionHash, input.subjectId],
	);
	if (!session || session.revoked_at !== null || Number(session.expires_at) <= Math.floor(Date.now() / 1000)) {
		return "person_unavailable";
	}
	return { personId: person.person_id, sessionEndsAt: Number(session.expires_at) * 1000 };
}

async function checkLiveProviderProof(tx: FenceTransaction, input: ProviderProof) {
	return runAsyncProviderSteps(tx, checkLiveProviderProofSteps(input));
}

/**
 * One clock decides: the server's. It is read after the locks are held and every read is done, so waiting for the
 * fence or a slow query cannot stand in for the moment of the write; nothing about the database's own clock is
 * compared with the deadline, so the two cannot disagree. The cutoff is whichever comes first: the end of the
 * password proof, or the end of this sign-in session.
 */
function proofRunsOut(deadline: number, sessionEndsAt: number): boolean {
	return Date.now() >= Math.min(deadline, sessionEndsAt);
}

/**
 * Add the active provider to a signed-in person's own sign-in. The provider
 * account is matched by issuer and subject only. An account that already
 * belongs to someone else is refused, and a person keeps one account per
 * provider. The person and their session are checked inside the fence so a
 * pause, removal or sign-out that lands first wins.
 */
export async function linkOidcIdentity(people: PeopleStore, input: ProviderProof): Promise<"linked" | "stale" | "expired" | "person_unavailable" | "identity_taken" | "already_linked"> {
	return runProviderWriteFence(people, function* () {
		const proof = yield* checkLiveProviderProofSteps(input);
		if (typeof proof === "string") return proof;
		// A link made under another client names no one under the active one: it neither holds the subject nor makes
		// the person already linked, and is replaced below by what this proof shows. A link with no client holds its
		// subject for its person, as at sign-in (`findOidcLoginSubject`), so it may be their only way in; only their own
		// proof replaces it.
		const [taken] = yield* providerQuery<{ person_id: string; client_id: string | null }>(
			`SELECT person_id, client_id FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?
				AND (client_id = ${activeClientSql} OR client_id IS NULL)`,
			[input.identity.issuer, input.identity.subject, input.revision],
		);
		if (taken && taken.person_id !== proof.personId) return "identity_taken" as const;
		if (taken?.client_id) return "linked" as const;
		const [own] = yield* providerQuery(
			`SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND person_id = ? AND client_id = ${activeClientSql}`,
			[input.identity.issuer, proof.personId, input.revision],
		);
		if (own) return "already_linked" as const;
		if (proofRunsOut(input.deadline, proof.sessionEndsAt)) return "expired" as const;
		yield* providerExec(
			`DELETE FROM people_oidc_identities WHERE issuer = ? AND (oidc_subject = ? OR person_id = ?)
				AND (client_id IS NULL OR client_id <> ${activeClientSql})`,
			[input.identity.issuer, input.identity.subject, proof.personId, input.revision],
		);
		// The client comes from the active configuration the proof was just checked against, in the same fence.
		yield* providerExec(
			`INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id)
			SELECT ?, ?, ?, client_id FROM people_oidc_config WHERE slot = 'active' AND revision = ? AND issuer = ?`,
			[input.identity.issuer, input.identity.subject, proof.personId, input.revision, input.identity.issuer],
		);
		return "linked" as const;
	});
}

/**
 * What a first password, confirmed through the provider, rests on, to be re-checked in the transaction that writes
 * it: the same proof as `linkOidcIdentity`, and that the provider account is still this person's. Any failure
 * writes nothing.
 */
export function providerPasswordFence(person: PersonRecord, input: Omit<ProviderProof, "subjectId">): FirstPasswordFence {
	const proof: ProviderProof = { ...input, subjectId: person.subjectId };
	// When the session the proof rests on ends, as `check` read it under the fence; until then the write may not happen.
	let sessionEndsAt: number | null = null;
	return {
		person,
		lockTables: ["people_oidc_config", "people", "people_oidc_identities"],
		async check(tx) {
			const live = await checkLiveProviderProof(tx, proof);
			if (typeof live === "string") return live;
			const [linked] = await tx.query(
				`SELECT 1 FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ? AND person_id = ? AND client_id = ${activeClientSql}`,
				[proof.identity.issuer, proof.identity.subject, live.personId, proof.revision],
			);
			if (!linked) return "not_linked";
			sessionEndsAt = live.sessionEndsAt;
			return proofRunsOut(proof.deadline, live.sessionEndsAt) ? "expired" : null;
		},
		// The deadline and the session's end are on the server's clock: a read after `check` cannot stretch them.
		stillCurrent: () => (sessionEndsAt === null || proofRunsOut(input.deadline, sessionEndsAt) ? "expired" : null),
	};
}
